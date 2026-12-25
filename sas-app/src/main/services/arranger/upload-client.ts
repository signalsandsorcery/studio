/**
 * Gateway upload client for Freeze & Push.
 *
 * Talks to /v1/arranger/* with the user's Clerk bearer token; PUTs stem bytes
 * DIRECTLY to Tigris via the presigned URLs the gateway mints (stem bytes
 * never transit the gateway — its 10 MB body cap stays intact). Begin is
 * idempotent by manifest hash, so resume-after-network-loss is just calling
 * `beginPush` again with the same manifest.
 */
import { jsonToSend } from '../../../shared/cut-text';
import { clientAttributionHeaders } from './sync/client-attribution';
import { parseArrangerLimit, type ArrangerLimitDetail } from './arranger-limit';
import * as fs from 'fs/promises';
import * as path from 'path';

import type { ArrangementContract } from '@signalsandsorcery/arranger-contract';
import { GATEWAY_URL } from '../../../shared/types/gateway-client.types';
import { getValidAuthToken } from '../../auth/clerk-oauth';
import type { BundleManifest } from './manifest-builder';
import { sharedBlobUploader, type PutOptions } from './sync/blob-uploader';
import { assertOnline } from '../trial-offline';

const JSON_TIMEOUT_MS = 30_000;
const PUT_TIMEOUT_MS = 120_000;
const PUT_RETRY_BACKOFFS_MS = [1_000, 3_000];

export interface UploadPlanEntry {
  sha256: string;
  size_bytes: number;
  url: string;
}

export interface UploadPlan {
  bundle_id: string;
  project_id: string;
  state: 'uploading' | 'sealed';
  bundle_hash: string;
  upload: UploadPlanEntry[];
  skipped: string[];
  expires_in_seconds: number;
}

export class ArrangerAuthError extends Error {}

/**
 * D-089 2a: the gateway asked us to slow down (429 on begin / finalize) — a calm, retryable state
 * ("The cloud is busy"), never a red error. `retryAfterMs` from Retry-After when it says.
 */
export class GatewayBusyError extends Error {
  constructor(
    readonly retryAfterMs: number | null,
    message: string,
    /**
     * S-496 (doc 12 §8.2): set when the 429 names a plan limit (`arranger_project_limit_exceeded`,
     * `arranger_storage_limit_exceeded`) rather than a rate limit. Additive: the legacy message and type are
     * unchanged; the core-project push words it (core-cloud-identity.ts `corePushLimitMessage`).
     */
    readonly limit: ArrangerLimitDetail | null = null
  ) {
    super(message);
    this.name = 'GatewayBusyError';
  }
}

export class IncompletePushError extends Error {
  constructor(public readonly missing: Array<{ sha256: string; reason: string }>) {
    super(`Push incomplete: ${missing.length} blob(s) not verified in storage`);
  }
}

/** The gateway origin (SAS_GATEWAY_URL overrides; the sync service shares it). */
export function gatewayBase(): string {
  return process.env.SAS_GATEWAY_URL || GATEWAY_URL;
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getValidAuthToken();
  if (!token) {
    throw new ArrangerAuthError('Not signed in — Freeze & Push requires an account.');
  }
  return { Authorization: `Bearer ${token}` };
}

async function gatewayJson<T>(
  method: 'POST' | 'GET' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline(`arranger gateway ${method} ${path}`);
  const headers = await authHeaders();
  const response = await fetch(`${gatewayBase()}${path}`, {
    method,
    // S-199: the gateway calls say who calls (never the presigned blob PUTs: extra headers can break their signature).
    headers: { ...headers, ...clientAttributionHeaders(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : jsonToSend(body),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  if (response.status === 401) {
    throw new ArrangerAuthError('Session expired — sign in again to push.');
  }
  const text = await response.text();
  if (!response.ok) {
    if (response.status === 409) {
      try {
        const detail = (JSON.parse(text) as { detail?: { error?: string; missing?: Array<{ sha256: string; reason: string }> } }).detail;
        if (detail?.error === 'bundle_incomplete' && detail.missing) {
          throw new IncompletePushError(detail.missing);
        }
      } catch (e) {
        if (e instanceof IncompletePushError) throw e;
        // fall through to the generic error below on parse failures
      }
    }
    if (response.status === 429) {
      const after = Number(response.headers?.get?.('retry-after'));
      throw new GatewayBusyError(Number.isFinite(after) && after > 0 ? after * 1000 : null, `The cloud is busy (${method} ${path}): try again shortly.`, parseArrangerLimit(text));
    }
    throw new Error(`Gateway ${method} ${path} failed (${response.status}): ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as T;
}

export async function beginPush(
  documentId: string,
  title: string,
  manifest: BundleManifest
): Promise<UploadPlan> {
  return gatewayJson<UploadPlan>('POST', '/v1/arranger/bundles', {
    document_id: documentId,
    title,
    manifest,
  });
}

/**
 * Seal a pushed bundle. `sync: true` marks a desktop BACKGROUND-SYNC seal
 * (S-065/S-092): the gateway then never auto-creates a cloud AI draft for it.
 * The interactive Freeze & Push sends no body (the default draft, as before).
 */
export async function finalizePush(bundleId: string, opts?: { sync?: boolean }): Promise<{ bundle_id: string; state: string }> {
  return gatewayJson('POST', `/v1/arranger/bundles/${bundleId}/finalize`, opts?.sync ? { sync: true } : undefined);
}

export interface RemoteProjectSummary {
  project_id: string;
  document_id: string;
  title: string | null;
  updated_at: string;
  latest_bundle: { bundle_id: string; sealed_at: string | null; bytes_total: number } | null;
}

export async function listRemoteProjects(): Promise<{ projects: RemoteProjectSummary[] }> {
  return gatewayJson('GET', '/v1/arranger/projects');
}

export interface CreateDraftResponse {
  draft_id: string;
  arrangement_id: string;
  job_id: number;
  status: string;
}

export async function createDraft(
  remoteProjectId: string,
  seed: number,
  style?: string
): Promise<CreateDraftResponse> {
  return gatewayJson('POST', `/v1/arranger/projects/${remoteProjectId}/drafts`, {
    seed,
    ...(style ? { style } : {}),
  });
}

export interface FreshnessLayer {
  scene_id: string;
  track_id: string;
  name: string | null;
}

export interface FreshnessReport {
  state: 'in_sync' | 'stale' | 'never_pushed' | 'unknown';
  changed: FreshnessLayer[];
  added: FreshnessLayer[];
  removed: FreshnessLayer[];
  last_sealed_at: string | null;
}

export interface SnapshotResponse {
  snapshot_hash: string;
  freshness: FreshnessReport;
}

/** Metadata heartbeat: POST the KB-scale project snapshot (blueprint §7). */
export async function postSnapshot(
  remoteProjectId: string,
  payload: unknown
): Promise<SnapshotResponse> {
  return gatewayJson('POST', `/v1/arranger/projects/${remoteProjectId}/snapshot`, payload);
}

export type FeedbackVerdict = 'good' | 'bad' | 'lock' | 'unlock';

export interface FeedbackResponse {
  accepted: number;
  dispositions: Record<string, string>;
}

export async function postFeedback(
  draftId: string,
  events: Array<{ block_id: string; verdict: FeedbackVerdict; tap_time_seconds?: number }>
): Promise<FeedbackResponse> {
  return gatewayJson('POST', `/v1/arranger/drafts/${draftId}/feedback`, { events });
}

export interface RemixResponse {
  draft_id: string;
  parent_draft_id: string;
  job_id: number;
  status: string;
  rerolled_blocks: string[];
  locked_blocks: string[];
}

export async function remixDraft(draftId: string): Promise<RemixResponse> {
  return gatewayJson('POST', `/v1/arranger/drafts/${draftId}/remix`);
}

export interface DraftInfo {
  draft_id: string;
  status: 'queued' | 'rendering' | 'ready' | 'failed';
  seed: number;
  contract_hash: string;
  duration_seconds: number | null;
  lufs: number | null;
  error: string | null;
  audio_url?: string;
  peaks_url?: string;
  /** Present when status === 'ready' — the full arrangement/0 contract. */
  contract?: ArrangementContract;
}

export async function getDraft(draftId: string): Promise<DraftInfo> {
  return gatewayJson('GET', `/v1/arranger/drafts/${draftId}`);
}

export interface StemUrlsResponse {
  urls: Record<string, string>; // content_hash → presigned GET
  expires_in_seconds: number;
}

/** Presigned GETs for a draft's stem blobs (Export Mix to Ableton). */
export async function getDraftStemUrls(
  draftId: string,
  contentHashes?: string[]
): Promise<StemUrlsResponse> {
  return gatewayJson('POST', `/v1/arranger/drafts/${draftId}/stem-urls`, {
    content_hashes: contentHashes ?? null,
  });
}

/**
 * Download a presigned URL to a local file (no auth header — the signature
 * IS the auth). Same retry posture as putBlob.
 */
export async function downloadFile(url: string, destPath: string): Promise<void> {
  assertOnline('arranger blob download'); // S-700 (dev-only): SAS_TRIAL_OFFLINE=1
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  let lastError: unknown;
  for (let attempt = 0; attempt <= PUT_RETRY_BACKOFFS_MS.length; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        await fs.writeFile(destPath, bytes);
        return;
      }
      lastError = new Error(`GET failed with status ${response.status}`);
      if (response.status < 500 && response.status !== 429) break; // not transient
    } catch (e) {
      lastError = e;
    }
    if (attempt < PUT_RETRY_BACKOFFS_MS.length) {
      await new Promise((r) => setTimeout(r, PUT_RETRY_BACKOFFS_MS[attempt]));
    }
  }
  throw new Error(
    `Download failed after ${PUT_RETRY_BACKOFFS_MS.length + 1} attempts: ${String(lastError)}`
  );
}

/**
 * PUT one blob to its presigned URL, with retry on transient failures. D-089 phase 1: streamed by
 * the low-priority upload process (blob-uploader.ts) — never read whole into this process's memory,
 * never TLS on the main event loop; `capBps` (bytes/s) paces it (absent = full speed).
 */
export async function putBlob(url: string, filePath: string, opts?: PutOptions): Promise<void> {
  return sharedBlobUploader().put(url, filePath, opts ?? {});
}
