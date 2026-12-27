import { AsyncLocalStorage } from "node:async_hooks";
import type { MicroUsd } from "./provenance.js";
import type { ConnectionCapture, KeyStatus, ProviderId } from "./secrets.js";

/**
 * Open-Core Cloud Extension Seam (`StudioContext`).
 *
 * Self-hosted RenderHaus runs with zero configuration (`getStudioContext() === undefined`),
 * using the local `DATA_DIR`, local `secrets.json`, and local monthly caps.
 *
 * When `renderhaus-cloud` wraps the OSS core, it registers a `CloudGateway` that resolves
 * each incoming HTTP or MCP request to an isolated `StudioContext` (`workspaces/<ws_id>/`),
 * injects platform provider keys in memory via `CredentialBroker`, enforces atomic `MicroUsd`
 * credit holds/settlements via `WalletAdapter`, and offloads settled media to Cloudflare R2
 * via `BlobStoreAdapter`.
 */

export interface CredentialBroker {
  /** Return an in-memory platform or tenant key + stable cache generation, or null if unavailable. */
  capture(workspaceId: string, provider: ProviderId): ConnectionCapture | null;
  /** Masked status shown in `/api/status` (never exposes raw key material). */
  status(workspaceId: string, provider: ProviderId): KeyStatus | null;
  /**
   * Whether the tenant is allowed to save/override their own BYOK keys in this workspace
   * (e.g. false on Free Pay-As-You-Go cloud tiers, true on Studio Pro seats). Defaults to true.
   */
  allowUserKeys?: boolean;
  /** True when the active key for `provider` comes from the platform pool (draws from Wallet). */
  usesPlatformWallet?(workspaceId: string, provider: ProviderId): boolean;
}

export type WalletBalanceSummary = {
  availableMicroUsd: number;
  heldMicroUsd: number;
  availableUsd: number;
  heldUsd: number;
  currency: "USD";
  tier?: string;
};

export interface WalletAdapter {
  /**
   * Atomically verify `available_microusd >= quoteMicroUsd` and place a hold before any paid
   * provider call leaves the process. Throw `BudgetError` when credits are insufficient.
   */
  hold(input: {
    workspaceId: string;
    jobId: string;
    provider: ProviderId | string;
    quoteMicroUsd: MicroUsd;
    inputCharacters?: number;
  }): void;

  /** Adjust an open hold (e.g. partial multi-segment progress). */
  adjustHold?(input: {
    workspaceId: string;
    jobId: string;
    remainingMicroUsd: MicroUsd;
  }): void;

  /** Record confirmed 1:1 provider API spend (in exact integer micro-USD). */
  settle(input: {
    workspaceId: string;
    jobId: string;
    provider: ProviderId | string;
    settledMicroUsd: MicroUsd;
    basis: string;
    evidenceState?: string | null;
  }): void;

  /** Release any remaining hold for a completed, rejected, canceled, or reconciled-zero job. */
  release(input: {
    workspaceId: string;
    jobId: string;
    reason: string;
  }): void;

  /** Live wallet balance exposed additively on `GET /api/status` for the Web Studio header pill. */
  balanceSummary?(workspaceId: string): WalletBalanceSummary;
}

export interface BlobStoreAdapter {
  /**
   * Optional signed CDN/R2 read redirect for `/files/*`. Return an `https://` URL to issue a
   * `302` redirect (offloading video Range streaming from server CPU), or `null` to stream from
   * the local NVMe workspace cache.
   */
  resolveReadUrl?(input: {
    workspaceId: string;
    relativePath: string;
    rangeHeader: string | null;
  }): string | null;

  /** Optional async hook fired after an asset blob, job output, or export lands on local disk. */
  onFileCommitted?(input: {
    workspaceId: string;
    relativePath: string;
    absPath: string;
    bytes: number;
    mime: string;
  }): void;
}

export type StudioContext = {
  workspaceId: string;
  dataDir: string;
  authMode?: "local" | "session" | "bearer_token";
  userId?: string | null;
  credentialBroker?: CredentialBroker;
  walletAdapter?: WalletAdapter;
  blobStore?: BlobStoreAdapter;
};

export type CloudAuthResult =
  | { ok: true; context: StudioContext }
  | { ok: false; status: 401 | 403 | 429; error: string; code?: string };

export type CloudRequestContext = {
  req: {
    header(name: string): string | undefined;
    path: string;
    method: string;
    raw: Request;
  };
};

export interface CloudGateway {
  /** Authenticate an incoming HTTP/MCP request and resolve its isolated `StudioContext`. */
  authenticate(c: CloudRequestContext): Promise<CloudAuthResult> | CloudAuthResult;
  /** Optional host allowlist override when serving custom cloud domains or tenant subdomains. */
  hostAllowed?(host: string): boolean;
  /** Return workspace contexts that currently have runnable/in-flight jobs for background worker ticks. */
  listActiveContexts?(): StudioContext[];
}

const storage = new AsyncLocalStorage<StudioContext>();
let registeredGateway: CloudGateway | null = null;

export function getStudioContext(): StudioContext | undefined {
  return storage.getStore();
}

export function currentWorkspaceId(): string {
  return storage.getStore()?.workspaceId ?? "local";
}

export function runWithStudioContext<T>(ctx: StudioContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function registerCloudGateway(gateway: CloudGateway | null): void {
  registeredGateway = gateway;
}

export function getCloudGateway(): CloudGateway | null {
  return registeredGateway;
}
