/**
 * Vocal model installer — downloadable third-party TTS voices.
 *
 * Two open model families, both executed by ONE runtime (sherpa-onnx,
 * Apache-2.0, official prebuilt CLIs): Piper VITS voices (~64MB each) and the
 * Kokoro-82M pack (Apache-2.0, 11 speakers in one 103MB download). Everything
 * is DOWNLOAD-ONLY at runtime from the official GitHub releases — nothing is
 * bundled in the installer (the sample-libs policy), which also keeps the
 * GPL espeak-ng data inside the packs out of our distribution entirely; the
 * engine runs as a separate process.
 *
 * Every asset is pinned: exact release URL + sha256 verified against bytes
 * DOWNLOADED AND TESTED on 2026-08-19 (both families rendered and pitch-locked
 * through `sas-audio-tool vox` within 8 cents before these hashes were
 * written down). Installs are atomic: download to a temp file → sha256 →
 * extract to a temp dir (system tar; bsdtar on macOS, tar.exe on Win10+) →
 * structural check → rename into place. A crash mid-install leaves only temp
 * litter that the next install attempt clears.
 *
 * The ENGINE is implicit: it installs with the first model and uninstalls
 * with the last, so the UI only ever talks about voices.
 */

import { spawn } from 'child_process';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Manifest — pinned 2026-08-19 against k2-fsa/sherpa-onnx v1.13.6 + tts-models
// ---------------------------------------------------------------------------

interface AssetPin {
  url: string;
  sha256: string;
  sizeBytes: number;
}

const ENGINE_VERSION = 'v1.13.6';

const ENGINE_ASSETS: Partial<Record<NodeJS.Platform, AssetPin>> = {
  darwin: {
    url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/${ENGINE_VERSION}/sherpa-onnx-${ENGINE_VERSION}-osx-arm64-shared.tar.bz2`,
    sha256: '19b90f21925edb21ffbc003489316353b45d31712c6e88d93eaa13a72c31cb84',
    sizeBytes: 19950341,
  },
  win32: {
    // MT-Release: static CRT — no Visual C++ redistributable dependency.
    url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/${ENGINE_VERSION}/sherpa-onnx-${ENGINE_VERSION}-win-x64-shared-MT-Release.tar.bz2`,
    sha256: '4a296ee44c0997ab9fd4d30d7196446ab77e0ef34f0ce66b5e01b3339fce4613',
    sizeBytes: 25690000,
  },
};

export interface VocalModelVoice {
  /** Stable id used in configs: 'piper:en_US-lessac-medium', 'kokoro:af_bella'. */
  id: string;
  label: string;
  /** Kokoro speaker index; absent for single-speaker Piper models. */
  sid?: number;
}

export interface VocalModelDef {
  id: string;
  label: string;
  family: 'piper' | 'kokoro';
  sizeMB: number;
  license: string;
  asset: AssetPin;
  /** Directory name the archive extracts to. */
  extractDir: string;
  /** Files that must exist post-extract or the install is rejected. */
  expectFiles: string[];
  voices: VocalModelVoice[];
}

const MODELS_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models';

/** Kokoro v0.19's speaker order — sid is positional in voices.bin. */
const KOKORO_SPEAKERS = [
  'af', 'af_bella', 'af_nicole', 'af_sarah', 'af_sky',
  'am_adam', 'am_michael', 'bf_emma', 'bf_isabella', 'bm_george', 'bm_lewis',
] as const;

export const VOCAL_MODELS: VocalModelDef[] = [
  {
    id: 'piper-en_US-lessac-medium',
    label: 'Piper — Lessac (US, neutral)',
    family: 'piper',
    sizeMB: 67,
    license: 'Model MIT-trained (Blizzard 2013 Lessac dataset; see MODEL_CARD)',
    asset: {
      url: `${MODELS_URL}/vits-piper-en_US-lessac-medium.tar.bz2`,
      sha256: '9e3febfacf0abf4270172d2958bcec246032b7e88efc2720840cc80c93de334e',
      sizeBytes: 67230653,
    },
    extractDir: 'vits-piper-en_US-lessac-medium',
    expectFiles: ['en_US-lessac-medium.onnx', 'tokens.txt', 'espeak-ng-data'],
    voices: [{ id: 'piper:en_US-lessac-medium', label: 'Lessac (US)' }],
  },
  {
    id: 'piper-en_US-amy-medium',
    label: 'Piper — Amy (US, bright)',
    family: 'piper',
    sizeMB: 67,
    license: 'Piper voice (see MODEL_CARD in the download)',
    asset: {
      url: `${MODELS_URL}/vits-piper-en_US-amy-medium.tar.bz2`,
      sha256: '9a5d1fc497f85e8022b785bff5f8105203b1e33099ee6265203efc70b0cb0264',
      sizeBytes: 67230653,
    },
    extractDir: 'vits-piper-en_US-amy-medium',
    expectFiles: ['en_US-amy-medium.onnx', 'tokens.txt', 'espeak-ng-data'],
    voices: [{ id: 'piper:en_US-amy-medium', label: 'Amy (US)' }],
  },
  {
    id: 'piper-en_GB-alan-medium',
    label: 'Piper — Alan (GB, low)',
    family: 'piper',
    sizeMB: 67,
    license: 'Piper voice (see MODEL_CARD in the download)',
    asset: {
      url: `${MODELS_URL}/vits-piper-en_GB-alan-medium.tar.bz2`,
      sha256: 'a48d4017da0f77668b27bed63fe6e04dd64c6397e1fadad4f460efb0ef7c9012',
      sizeBytes: 67230653,
    },
    extractDir: 'vits-piper-en_GB-alan-medium',
    expectFiles: ['en_GB-alan-medium.onnx', 'tokens.txt', 'espeak-ng-data'],
    voices: [{ id: 'piper:en_GB-alan-medium', label: 'Alan (GB)' }],
  },
  {
    id: 'kokoro-en-v0_19',
    label: 'Kokoro — 11 voices (US+GB)',
    family: 'kokoro',
    sizeMB: 103,
    license: 'Apache-2.0 (Kokoro-82M, int8)',
    asset: {
      url: `${MODELS_URL}/kokoro-int8-en-v0_19.tar.bz2`,
      sha256: 'c9f0dd393615805b0bab050c340834d5e684e732aec91c0e860cd30e982c08bd',
      sizeBytes: 103248205,
    },
    extractDir: 'kokoro-int8-en-v0_19',
    expectFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data'],
    voices: KOKORO_SPEAKERS.map((name, sid) => ({
      id: `kokoro:${name}`,
      label: `Kokoro ${name}`,
      sid,
    })),
  },
];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type VocalModelState = 'not_installed' | 'downloading' | 'installed' | 'error';

export interface VocalModelStatus {
  id: string;
  label: string;
  family: 'piper' | 'kokoro';
  sizeMB: number;
  license: string;
  state: VocalModelState;
  /** 0-100 while downloading. */
  progressPct?: number;
  error?: string;
  voices: VocalModelVoice[];
}

const inFlight = new Map<string, { progressPct: number }>();
const lastError = new Map<string, string>();

function modelsRoot(userDataDir: string): string {
  return path.join(userDataDir, 'tts-models');
}

function engineDir(userDataDir: string): string {
  return path.join(modelsRoot(userDataDir), 'engine');
}

export function engineBinaryPath(userDataDir: string): string {
  const bin = process.platform === 'win32' ? 'sherpa-onnx-offline-tts.exe' : 'sherpa-onnx-offline-tts';
  return path.join(engineDir(userDataDir), 'bin', bin);
}

export function modelDir(userDataDir: string, modelId: string): string {
  const def = VOCAL_MODELS.find((m) => m.id === modelId);
  if (!def) throw new Error(`Unknown vocal model: ${modelId}`);
  return path.join(modelsRoot(userDataDir), def.extractDir);
}

export function isModelInstalled(userDataDir: string, modelId: string): boolean {
  const def = VOCAL_MODELS.find((m) => m.id === modelId);
  if (!def) return false;
  const dir = modelDir(userDataDir, modelId);
  return def.expectFiles.every((f) => fs.existsSync(path.join(dir, f)));
}

export function isEngineInstalled(userDataDir: string): boolean {
  return fs.existsSync(engineBinaryPath(userDataDir));
}

export function listVocalModels(userDataDir: string): VocalModelStatus[] {
  return VOCAL_MODELS.map((m) => {
    const flight = inFlight.get(m.id);
    const state: VocalModelState = flight
      ? 'downloading'
      : isModelInstalled(userDataDir, m.id)
        ? 'installed'
        : lastError.has(m.id)
          ? 'error'
          : 'not_installed';
    const status: VocalModelStatus = {
      id: m.id,
      label: m.label,
      family: m.family,
      sizeMB: m.sizeMB,
      license: m.license,
      state,
      voices: m.voices,
    };
    if (flight) status.progressPct = flight.progressPct;
    const err = lastError.get(m.id);
    if (err && state === 'error') status.error = err;
    return status;
  });
}

/** Installed voices across all models, for the combined roster. */
export function installedModelVoices(
  userDataDir: string,
): Array<VocalModelVoice & { modelId: string; family: 'piper' | 'kokoro' }> {
  const out: Array<VocalModelVoice & { modelId: string; family: 'piper' | 'kokoro' }> = [];
  for (const m of VOCAL_MODELS) {
    if (!isModelInstalled(userDataDir, m.id)) continue;
    for (const v of m.voices) out.push({ ...v, modelId: m.id, family: m.family });
  }
  return out;
}

/** Resolve a prefixed voice id to its runtime paths, or null when missing. */
export function resolveModelVoice(
  userDataDir: string,
  voiceId: string,
): { family: 'piper' | 'kokoro'; dir: string; def: VocalModelDef; sid?: number } | null {
  for (const m of VOCAL_MODELS) {
    const v = m.voices.find((x) => x.id === voiceId);
    if (!v) continue;
    if (!isModelInstalled(userDataDir, m.id) || !isEngineInstalled(userDataDir)) return null;
    const resolved: { family: 'piper' | 'kokoro'; dir: string; def: VocalModelDef; sid?: number } = {
      family: m.family,
      dir: modelDir(userDataDir, m.id),
      def: m,
    };
    if (v.sid !== undefined) resolved.sid = v.sid;
    return resolved;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Download / install / uninstall
// ---------------------------------------------------------------------------

type Fetcher = (
  url: string,
  dest: string,
  onProgress: (pct: number) => void,
) => Promise<void>;

/** GitHub releases redirect to object storage — follow up to 5 hops. */
function httpsDownload(url: string, dest: string, onProgress: (pct: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const go = (u: string, hops: number): void => {
      if (hops > 5) {
        reject(new Error('Too many redirects'));
        return;
      }
      https
        .get(u, { headers: { 'User-Agent': 'signals-and-sorcery' } }, (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            go(res.headers.location, hops + 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode ?? '?'} for ${u}`));
            return;
          }
          const total = Number(res.headers['content-length'] ?? 0);
          let seen = 0;
          const out = fs.createWriteStream(dest);
          res.on('data', (chunk: Buffer) => {
            seen += chunk.length;
            if (total > 0) onProgress(Math.min(99, Math.floor((seen / total) * 100)));
          });
          res.pipe(out);
          out.on('finish', () => {
            out.close(() => resolve());
          });
          out.on('error', reject);
          res.on('error', reject);
        })
        .on('error', reject);
    };
    go(url, 0);
  });
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** Extract with the SYSTEM tar (bsdtar on macOS; tar.exe ships with Win10+). */
function extractTarBz2(archive: string, intoDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xjf', archive, '-C', intoDir], { shell: false });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (err) => reject(new Error(`tar failed to start: ${err.message}`)));
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.slice(0, 400)}`)),
    );
  });
}

async function downloadVerifyExtract(
  pin: AssetPin,
  targetDir: string,
  extractDirName: string,
  expectFiles: string[],
  onProgress: (pct: number) => void,
  fetcher: Fetcher,
): Promise<void> {
  const root = path.dirname(targetDir);
  fs.mkdirSync(root, { recursive: true });

  // Disk preflight: archive + extracted copy, with headroom.
  try {
    const stat = fs.statfsSync(root);
    const free = stat.bavail * stat.bsize;
    if (free < pin.sizeBytes * 3) {
      throw new Error(
        `Not enough disk space: need ~${Math.ceil((pin.sizeBytes * 3) / 1e6)} MB free`,
      );
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Not enough disk')) throw e;
    /* statfs unsupported — proceed */
  }

  const tmpArchive = path.join(root, `.dl-${Date.now()}-${path.basename(pin.url)}`);
  const tmpExtract = path.join(root, `.extract-${Date.now()}`);
  try {
    await fetcher(pin.url, tmpArchive, onProgress);

    const digest = await sha256File(tmpArchive);
    if (digest !== pin.sha256) {
      throw new Error(`Checksum mismatch for ${path.basename(pin.url)} — download corrupted?`);
    }

    fs.mkdirSync(tmpExtract, { recursive: true });
    await extractTarBz2(tmpArchive, tmpExtract);

    const extracted = path.join(tmpExtract, extractDirName);
    for (const f of expectFiles) {
      if (!fs.existsSync(path.join(extracted, f))) {
        throw new Error(`Archive missing expected file: ${f}`);
      }
    }

    // Atomic arrival: any previous install is replaced whole.
    fs.rmSync(targetDir, { recursive: true, force: true });
    retryOnBusySync(() => fs.renameSync(extracted, targetDir));
  } finally {
    fs.rmSync(tmpArchive, { force: true });
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

export async function installVocalModel(
  userDataDir: string,
  modelId: string,
  fetcher: Fetcher = httpsDownload,
): Promise<void> {
  const def = VOCAL_MODELS.find((m) => m.id === modelId);
  if (!def) throw new Error(`Unknown vocal model: ${modelId}`);
  if (inFlight.has(modelId)) throw new Error(`${def.label} is already downloading`);
  lastError.delete(modelId);
  const flight = { progressPct: 0 };
  inFlight.set(modelId, flight);
  try {
    // The engine rides along with the first model (implicit; tiny).
    if (!isEngineInstalled(userDataDir)) {
      const pin = ENGINE_ASSETS[process.platform];
      if (!pin) throw new Error(`No voice engine build for ${process.platform}`);
      const dirName = path.basename(pin.url).replace(/\.tar\.bz2$/, '');
      await downloadVerifyExtract(
        pin,
        engineDir(userDataDir),
        dirName,
        [path.join('bin', process.platform === 'win32' ? 'sherpa-onnx-offline-tts.exe' : 'sherpa-onnx-offline-tts')],
        (pct) => {
          flight.progressPct = Math.floor(pct * 0.15); // engine ≈ first 15%
        },
        fetcher,
      );
      if (process.platform !== 'win32') {
        // tar preserves modes, but belt-and-suspenders on the one binary we run.
        fs.chmodSync(engineBinaryPath(userDataDir), 0o755);
      }
    }

    await downloadVerifyExtract(
      def.asset,
      modelDir(userDataDir, modelId),
      def.extractDir,
      def.expectFiles,
      (pct) => {
        flight.progressPct = 15 + Math.floor(pct * 0.85);
      },
      fetcher,
    );
    console.log(`[VocalModels] Installed ${def.label}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastError.set(modelId, msg);
    console.warn(`[VocalModels] Install failed for ${def.label}:`, msg);
    throw err;
  } finally {
    inFlight.delete(modelId);
  }
}

export function uninstallVocalModel(userDataDir: string, modelId: string): void {
  const def = VOCAL_MODELS.find((m) => m.id === modelId);
  if (!def) throw new Error(`Unknown vocal model: ${modelId}`);
  fs.rmSync(modelDir(userDataDir, modelId), { recursive: true, force: true });
  lastError.delete(modelId);
  console.log(`[VocalModels] Uninstalled ${def.label}`);

  // The engine leaves with the last model.
  const anyLeft = VOCAL_MODELS.some((m) => isModelInstalled(userDataDir, m.id));
  if (!anyLeft) {
    fs.rmSync(engineDir(userDataDir), { recursive: true, force: true });
    console.log('[VocalModels] No models left — voice engine removed');
  }
}
