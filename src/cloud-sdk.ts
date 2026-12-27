/**
 * Public Open-Core Cloud SDK for `renderhaus-cloud`.
 *
 * Keeps the self-hosted AGPL studio 100% standalone while giving the private
 * commercial cloud wrapper a clean, typed integration boundary.
 */
export { app } from "./server/app.js";
export {
  registerCloudGateway,
  getCloudGateway,
  runWithStudioContext,
  getStudioContext,
  currentWorkspaceId,
  type StudioContext,
  type CloudGateway,
  type CloudRequestContext,
  type CloudAuthResult,
  type WalletAdapter,
  type WalletBalanceSummary,
  type CredentialBroker,
  type BlobStoreAdapter,
} from "./core/studio-context.js";
export { BudgetError } from "./core/spend.js";
export { startRunner, stopRunner, stopRunnerAndDrain, kickRunner } from "./core/runner.js";
export { closeDb, getDb } from "./core/db.js";
export { assertPathInsideWorkspace, WorkspacePathError } from "./core/paths.js";
export { redact, log } from "./core/log.js";
export {
  PROVIDERS,
  PROVIDER_NAMES,
  CORE_PROVIDERS,
  maskKey,
  type ProviderId,
  type KeyStatus,
  type ConnectionCapture,
} from "./core/secrets.js";
export type { MicroUsd } from "./core/provenance.js";
