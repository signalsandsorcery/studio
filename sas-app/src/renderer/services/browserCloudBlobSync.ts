// Cloud audio blob sync for SaaS Web Lab projects.
// Uploads OPFS/IDB user-imported audio blobs (sample loops, recordings, own sounds)
// to Tigris/S3 via /v1/studio/projects/{id}/blobs/presign-put + PUT .../peaks,
// and hydrates missing blobs on open from GET /v1/studio/projects/{id}/blobs/{sha256}.

import { parseOwnSound } from '../../shared/audio/own-sounds';
import { isTrackAudio } from '../../shared/sasplay/track-audio';
import type { BrowserPluginTrack } from './browserPluginState';
import { fetchBytesWithRetry } from './browserSamplePackCache';
import { hasLocalAudioBytes, readTrackAudio, storeLocalAudioBytes } from './browserSamples';
import { importAudioBytes, sha256Hex } from './browserWavImport';

export interface ProjectAudioBlobRef {
  sha256: string;
  kind: 'stem' | 'take' | 'misc';
  ext: 'wav';
  byte_size?: number;
  filename?: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const confirmedUploads = new Set<string>();

export function resetConfirmedUploads(): void {
  confirmedUploads.clear();
}

export function isValidBlobRef(value: unknown): value is ProjectAudioBlobRef {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sha256 === 'string' &&
    SHA256_RE.test(v.sha256) &&
    (v.kind === 'stem' || v.kind === 'take' || v.kind === 'misc') &&
    v.ext === 'wav'
  );
}

/** Collect unique content-addressed audio blob refs used by a project's tracks. */
export function collectProjectAudioBlobs(tracks: readonly BrowserPluginTrack[]): ProjectAudioBlobRef[] {
  const bySha = new Map<string, ProjectAudioBlobRef>();
  for (const track of tracks) {
    const meta = track.meta;
    if (isTrackAudio(meta?.audio)) {
      const sha256 = meta.audio.sha256.toLowerCase();
      if (SHA256_RE.test(sha256) && !bySha.has(sha256)) {
        const sampleMeta = meta.sample && typeof meta.sample === 'object'
          ? (meta.sample as { filename?: unknown })
          : undefined;
        const filename = typeof sampleMeta?.filename === 'string' && sampleMeta.filename.trim()
          ? sampleMeta.filename.trim()
          : `${sha256}.wav`;
        bySha.set(sha256, {
          sha256,
          kind: track.contentType === 'audio' ? 'take' : 'misc',
          ext: 'wav',
          filename,
        });
      }
    }
    const own = parseOwnSound(typeof meta?.presetId === 'string' ? meta.presetId : undefined);
    if (own && SHA256_RE.test(own.sha256.toLowerCase()) && !bySha.has(own.sha256.toLowerCase())) {
      const sha256 = own.sha256.toLowerCase();
      bySha.set(sha256, {
        sha256,
        kind: 'misc',
        ext: 'wav',
        filename: `${sha256}.wav`,
      });
    }
  }
  return Array.from(bySha.values());
}

/** Upload any locally stored audio blobs referenced by `tracks` that have not yet been confirmed for `projectId`. */
export async function uploadProjectBlobsToCloud(opts: {
  projectId: string;
  tracks: readonly BrowserPluginTrack[];
  authHeader: Record<string, string>;
  gatewayBase?: string;
  readLocalBytes?: (sha256: string) => Promise<Uint8Array | null>;
  uploadBytes?: typeof importAudioBytes;
}): Promise<{ uploaded: ProjectAudioBlobRef[]; failed: string[] }> {
  const refs = collectProjectAudioBlobs(opts.tracks);
  if (refs.length === 0 || !opts.authHeader.Authorization) {
    return { uploaded: refs, failed: [] };
  }
  const readBytes =
    opts.readLocalBytes ??
    (async (sha256: string): Promise<Uint8Array | null> => {
      try {
        return new Uint8Array(await readTrackAudio({ sha256, storage: 'opfs' }));
      } catch {
        return null;
      }
    });
  const doUpload = opts.uploadBytes ?? importAudioBytes;

  const uploaded: ProjectAudioBlobRef[] = [];
  const failed: string[] = [];

  for (const ref of refs) {
    const cacheKey = `${opts.projectId}:${ref.sha256}`;
    if (confirmedUploads.has(cacheKey)) {
      uploaded.push(ref);
      continue;
    }
    try {
      const bytes = await readBytes(ref.sha256);
      if (!bytes || bytes.byteLength === 0) {
        failed.push(ref.sha256);
        continue;
      }
      const res = await doUpload(ref.filename ?? `${ref.sha256}.wav`, bytes, {
        projectId: opts.projectId,
        gatewayBase: opts.gatewayBase,
        authHeader: opts.authHeader,
        kind: ref.kind,
      });
      if (res.uploaded) {
        confirmedUploads.add(cacheKey);
        uploaded.push({ ...ref, byte_size: bytes.byteLength });
      } else {
        failed.push(ref.sha256);
      }
    } catch {
      failed.push(ref.sha256);
    }
  }
  return { uploaded, failed };
}

/** Download any referenced cloud audio blobs missing from local OPFS/IDB storage, verifying SHA-256 integrity. */
export async function hydrateProjectBlobsFromCloud(opts: {
  projectId: string;
  blobs: readonly ProjectAudioBlobRef[];
  authHeader: Record<string, string>;
  gatewayBase?: string;
  hasLocalBytes?: (sha256: string) => Promise<boolean>;
  writeLocalBytes?: (sha256: string, bytes: Uint8Array) => Promise<void>;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  maxRetries?: number;
  baseDelayMs?: number;
}): Promise<{ hydrated: string[]; failed: string[] }> {
  if (opts.blobs.length === 0 || !opts.authHeader.Authorization) {
    return { hydrated: [], failed: [] };
  }
  const base = opts.gatewayBase ?? '';
  const hasLocal = opts.hasLocalBytes ?? hasLocalAudioBytes;
  const writeLocal = opts.writeLocalBytes ?? storeLocalAudioBytes;
  const doFetch = opts.fetcher ?? fetch;

  const hydrated: string[] = [];
  const failed: string[] = [];

  for (const ref of opts.blobs) {
    if (!SHA256_RE.test(ref.sha256)) continue;
    try {
      if (await hasLocal(ref.sha256)) {
        confirmedUploads.add(`${opts.projectId}:${ref.sha256}`);
        continue;
      }
      const metaRes = await doFetch(
        `${base}/v1/studio/projects/${encodeURIComponent(opts.projectId)}/blobs/${encodeURIComponent(ref.sha256)}`,
        { headers: { ...opts.authHeader } },
      );
      if (!metaRes.ok) {
        failed.push(ref.sha256);
        continue;
      }
      const meta = (await metaRes.json()) as { download_url?: string };
      if (!meta?.download_url) {
        failed.push(ref.sha256);
        continue;
      }
      const fetched = await fetchBytesWithRetry(meta.download_url, undefined, {
        fetcher: opts.fetcher,
        maxRetries: opts.maxRetries ?? 2,
        baseDelayMs: opts.baseDelayMs ?? 300,
        stallTimeoutMs: 20_000,
        rejectHtml: true,
      });
      if (!fetched.ok) {
        failed.push(ref.sha256);
        continue;
      }
      const actualSha = await sha256Hex(fetched.bytes);
      if (actualSha !== ref.sha256) {
        failed.push(ref.sha256);
        continue;
      }
      await writeLocal(ref.sha256, fetched.bytes);
      confirmedUploads.add(`${opts.projectId}:${ref.sha256}`);
      hydrated.push(ref.sha256);
    } catch {
      failed.push(ref.sha256);
    }
  }
  return { hydrated, failed };
}
