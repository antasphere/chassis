import type { z } from 'zod';
import { bootPlatform, releasePlatform, type ReleaseReport } from './boot.js';
import type { BootOverrides, BootResult, ToolDefinition } from './tool-definition.js';

export { type AppDeps, createApp, postgresErrorCode } from './app.js';
export type { ReleaseReport } from './boot.js';
export type { RunDueOptions, RunDueReport } from './jobs/run-due.js';
export type { ExportEntriesFn, ExportEntry } from './api/export.js';
export {
  EMPTY_TOOL_ENTITLEMENTS,
  HUB_USAGE_SCOPE,
  HubCreditCheck,
  HubMachineToken,
  HubUsagePoster,
  EntitlementProfiles,
  assertToolEntitlements,
  type ToolEntitlementDeclaration
} from './entitlements/index.js';
export type {
  ApiContext,
  ApiRateLimitContext,
  ApiRoutesContext,
  BodyCap,
  BodyLimitVerdict,
  BootOverrides,
  BootResult,
  FilePolicy,
  JobsContext,
  PlatformCore,
  ServiceCore,
  ToolApiSlots,
  ToolAppSlots,
  ToolBuckets,
  ToolCopy,
  ToolDefinition,
  ToolRateLimiters
} from './tool-definition.js';

/** A platform: one tool definition bound to the chassis' locked composition. */
export interface Platform<TEnvShape extends z.ZodRawShape, TDomain, TEvents, TToolOverrides> {
  /**
   * The boot sequence, in its locked order: env → logger → db probe → secret →
   * migrations under advisory lock → app assembly → ready.
   */
  boot: (
    source?: NodeJS.ProcessEnv,
    overrides?: BootOverrides<TToolOverrides>
  ) => Promise<BootResult<TEnvShape, TDomain, TEvents>>;
  /**
   * The release step (PRDCT-6525), once per deploy before traffic: the
   * migrations under their lock, then the job runtime's install (pg-boss's
   * schema, every queue and schedule, the runtime tables), on
   * `DATABASE_DIRECT_URL` when set; then everything it opened is closed. It
   * serves nothing and runs no job; `AUTO_MIGRATE` and `SERVICE_ROLE` are
   * ignored. Throws on any failure.
   */
  release: (source?: NodeJS.ProcessEnv, overrides?: BootOverrides<TToolOverrides>) => Promise<ReleaseReport>;
}

/**
 * THE composition entry. A tool fills the named slots of `ToolDefinition`;
 * the chassis owns every ordering (boot.ts, api/create-api.ts, app.ts).
 */
export function createPlatform<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string = never,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  TEvents = {},
  TToolOverrides = never
>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>
): Platform<TEnvShape, TDomain, TEvents, TToolOverrides> {
  return {
    boot: (source, overrides) => bootPlatform(tool, source, overrides),
    release: (source, overrides) => releasePlatform(tool, source, overrides)
  };
}
export type {
  MembershipRemovalContext,
  MembershipRemovalHook,
  RemovedMembership,
  RemovalCounts
} from './members/removal.js';
export type {
  WebhookCatalogDeclaration,
  WebhookEmitter,
  WebhookEventDeclaration,
  WebhookSubjectDeclaration,
  WebhookSubjectValue
} from './webhooks/index.js';
export type { ToolConnections } from './tool-definition.js';
export type {
  HubAnswer,
  HubMethod,
  HubRequest,
  HubRequestOutcome,
  HubRequestRefusal,
  ToolHub
} from './identity/hub-request.js';
export type {
  ConnectionCatalogDeclaration,
  ConnectionDeliveryContext,
  ConnectionDeliveryResult,
  ConnectionFieldDeclaration,
  ConnectionFieldsChangedContext,
  ConnectionProbeContext,
  ConnectionProbeResult,
  ConnectionSourceDeclaration,
  ConnectionVerifier,
  ConnectionVerifierContext,
  ConnectionVerifierVerdict,
  SiblingAnswer,
  SiblingCallOutcome,
  SiblingCallRefusal,
  SiblingDeclaration,
  SiblingHandle,
  SiblingMethod,
  SiblingOutcome,
  SiblingWork,
  ToolSiblings
} from './connections/index.js';
