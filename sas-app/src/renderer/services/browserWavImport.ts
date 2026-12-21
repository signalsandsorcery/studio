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

function inferBlobExt(fileName: string): 'wav' | 'qoa' | 'json' {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.qoa')) return 'qoa';
  if (lower.endsWith('.json')) return 'json';
  return 'wav';
}

function inferContentType(ext: 'wav' | 'qoa' | 'json'): string {
  if (ext === 'json') return 'application/json';
  if (ext === 'qoa') return 'application/octet-stream';
  return 'audio/wav';
}

export async function importAudioBytes(
  fileName: string,
  bytes: Uint8Array,
  opts?: {
    projectId?: string | null;
    gatewayBase?: string;
    authHeader?: Record<string, string>;
    kind?: 'stem' | 'export' | 'take' | 'misc';
  },
): Promise<ImportedBlobResult> {
  const sha256 = await sha256Hex(bytes);
  const peaks = computePeaksFromBytes(bytes, 32);
  let uploaded = false;

  if (opts?.projectId && opts?.authHeader?.Authorization && bytes.length > 0) {
    const base = opts.gatewayBase ?? '';
    const ext = inferBlobExt(fileName);
    const contentType = inferContentType(ext);
    try {
      const presignRes = await fetch(
        `${base}/v1/studio/projects/${encodeURIComponent(opts.projectId)}/blobs/presign-put`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...opts.authHeader },
          body: JSON.stringify({
            sha256,
            ext,
            kind: opts.kind ?? 'misc',
            byte_size: bytes.length,
            content_type: contentType,
          }),
        },
      );
      if (presignRes.ok) {
        const presign = (await presignRes.json()) as {
          sha256?: string;
          key?: string;
          upload_url?: string;
          deduplicated?: boolean;
        };
        const targetSha = presign.sha256 || sha256;
        if (presign.deduplicated) {
          uploaded = true;
        } else if (presign.upload_url) {
          const rawBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          const putRes = await fetch(presign.upload_url, {
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: rawBuf,
          });
          if (putRes.ok) {
            uploaded = true;
          }
        }
        if (uploaded) {
          await fetch(
            `${base}/v1/studio/projects/${encodeURIComponent(opts.projectId)}/blobs/${encodeURIComponent(targetSha)}/peaks`,
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', ...opts.authHeader },
              body: JSON.stringify({ peaks }),
            },
          ).catch(() => {});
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
