// Browser-mode WAV/audio import helper for S-1109 Phase 3.
// Computes SHA-256 content hash, generates normalized waveform peaks,
// uploads via /v1/studio/projects/{id}/blobs/presign-put + PUT .../peaks when signed in,
// and stores local preview record when signed out / offline.

export interface ImportedBlobResult {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  peaks: number[];
  uploaded: boolean;
  storage: 'remote' | 'local-preview';
}

const localImports = new Map<string, ImportedBlobResult>();

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function computePeaksFromBytes(bytes: Uint8Array, buckets = 32): number[] {
  if (bytes.length === 0 || buckets <= 0) return [];
  const step = Math.max(1, Math.floor(bytes.length / buckets));
  const peaks: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    const start = i * step;
    if (start >= bytes.length) {
      peaks.push(0);
      continue;
    }
    const end = Math.min(bytes.length, start + step);
    let maxVal = 0;
    for (let j = start; j < end; j += 1) {
      const centered = Math.abs(bytes[j] - 128) / 128;
      if (centered > maxVal) maxVal = centered;
    }
    peaks.push(Number(maxVal.toFixed(4)));
  }
  return peaks;
}

export async function importAudioBytes(
  fileName: string,
  bytes: Uint8Array,
  opts?: {
    projectId?: string | null;
    gatewayBase?: string;
    authHeader?: Record<string, string>;
  },
): Promise<ImportedBlobResult> {
  const sha256 = await sha256Hex(bytes);
  const peaks = computePeaksFromBytes(bytes, 32);
  let uploaded = false;

  if (opts?.projectId && opts?.authHeader?.Authorization) {
    const base = opts.gatewayBase ?? '';
    try {
      const presignRes = await fetch(
        `${base}/v1/studio/projects/${encodeURIComponent(opts.projectId)}/blobs/presign-put`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...opts.authHeader },
          body: JSON.stringify({ fileName, sha256, sizeBytes: bytes.length }),
        },
      );
      if (presignRes.ok) {
        const presign = (await presignRes.json()) as { putUrl?: string; blobId?: string };
        if (presign.putUrl) {
          const rawBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          const putRes = await fetch(presign.putUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'audio/wav' },
            body: rawBuf,
          });
          if (putRes.ok) {
            uploaded = true;
            if (presign.blobId) {
              await fetch(
                `${base}/v1/studio/projects/${encodeURIComponent(opts.projectId)}/blobs/${encodeURIComponent(presign.blobId)}/peaks`,
                {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json', ...opts.authHeader },
                  body: JSON.stringify({ peaks }),
                },
              ).catch(() => {});
            }
          }
        }
      }
    } catch {
      uploaded = false;
    }
  }

  const record: ImportedBlobResult = {
    fileName,
    sizeBytes: bytes.length,
    sha256,
    peaks,
    uploaded,
    storage: uploaded ? 'remote' : 'local-preview',
  };
  localImports.set(sha256, record);
  return record;
}

export function getLocalImportedBlobs(): ImportedBlobResult[] {
  return Array.from(localImports.values());
}
