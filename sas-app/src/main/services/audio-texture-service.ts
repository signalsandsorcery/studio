/**
 * Audio Texture Service
 * Handles Lyria 3 audio generation via sas-gateway and file storage
 * Includes audio processing for downbeat detection and bar-aligned trimming
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import { BrowserWindow } from 'electron';
// DeclarAgent retired in Commit D; processAudio() now always goes
// through the direct-spawn path (originally the fallback when the
// DeclarAgent binary was unavailable).
import { Agent } from 'undici';
import { getValidAuthToken } from '../auth/clerk-oauth';
import { GATEWAY_URL, GATEWAY_ENDPOINTS } from '../../shared/types/gateway-client.types';
import { AudioToolInstallerService } from './audio-tool-installer';
import { assertOnline } from './trial-offline';
import { generationSignal } from './generations';
import { getConsistentUserDataPath } from '../../shared/paths';
import type {
  AudioTextureRequest,
  AudioTextureResponse,
  AudioTextureResult
} from '../../shared/types/audio-texture.types';
import {
  CUE_POINTS_SCHEMA_VERSION,
  CuePointsSchema,
  type CuePoints,
} from '../../shared/types/audio-cue-points.types';
import { barsToQn, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { concatenateWavs } from '../utils/wav-concat';
import { readWavInfo } from '../utils/wav-internals';
import { limitReached, neverSignedIn, refusalOf, signInExpired } from './ai-refusal';

/**
 * Lyria-3 caps each generation at ~30 seconds. We budget 28 s so we have
 * headroom for the upstream trim+downbeat-align pass to land an exact bar
 * count without ever pushing past the model's hard ceiling.
 *
 * Used by `computeLyriaChunkBars` to pick the largest power-of-two bar
 * count that fits at a given BPM. When the scene needs more bars than
 * that, the texture pipeline splices N copies of the chunk back-to-back.
 */
export const MAX_LYRIA_SECONDS = 28;

/**
 * Allowed bar lengths for an audio-texture chunk. Mirrors the canonical
 * scene bar set (`ALLOWED_SCENE_BARS` in `transition-bars.ts`) — keeping
 * the chunk in this set guarantees the splice repeat-count is always an
 * integer power of two, which keeps the math (and the cue-point tiling)
 * trivially correct for every supported scene length.
 */
const ALLOWED_CHUNK_BARS = [2, 4, 8, 16] as const;

export interface ChunkPlan {
  /** Bar count requested from Lyria (always one of {2, 4, 8, 16}). */
  chunkBars: number;
  /** How many copies of the chunk are spliced to fill `targetBars`. */
  repeatCount: number;
}

const meterOr44 = (timeSignature: string | undefined): string | undefined => (tryParseTimeSignature(timeSignature) ? timeSignature : undefined);

/**
 * The bars and the quarter notes in each, as the audio tool counts them: whole numbers only. Of a metre whose bar ends on
 * half a quarter note (7/8), two bars are one of the tool's.
 */
export function barsForTheTool(bars: number, timeSignature: string | undefined): { bars: number; meter: number } {
  const meter = barsToQn(1, meterOr44(timeSignature));
  for (const together of [1, 2, 4]) {
    if (Number.isInteger(meter * together) && bars % together === 0) return { bars: bars / together, meter: meter * together };
  }
  return { bars: Math.max(1, Math.round(bars * meter)), meter: 1 };
}

/**
 * Pick the largest allowed bar count that BOTH (a) fits inside the
 * Lyria 28 s budget at this BPM and (b) divides `targetBars` evenly.
 * Throws when no member of {2, 4, 8, 16} fits the BPM budget — in
 * practice that means BPM ≲ 17, which is below any realistic scene
 * tempo.
 */
export function computeLyriaChunkBars(targetBars: number, bpm: number, timeSignature?: string): ChunkPlan {
  if (!Number.isFinite(targetBars) || targetBars <= 0) {
    throw new Error(`computeLyriaChunkBars: targetBars must be positive, got ${targetBars}`);
  }
  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new Error(`computeLyriaChunkBars: bpm must be positive, got ${bpm}`);
  }
  // A bar of 4/4 lasts (4 * 60) / bpm seconds, one of 3/4 three quarters of that.
  const chunkBarsCeiling = Math.floor((MAX_LYRIA_SECONDS * bpm) / (60 * barsToQn(1, meterOr44(timeSignature))));
  let chunkBars = 0;
  for (const candidate of ALLOWED_CHUNK_BARS) {
    if (candidate <= targetBars && candidate <= chunkBarsCeiling) {
      chunkBars = candidate;
    }
  }
  if (chunkBars === 0) {
    throw new Error(
      `computeLyriaChunkBars: BPM ${bpm} is too slow to fit any allowed chunk ` +
      `(min ${ALLOWED_CHUNK_BARS[0]} bars) inside the ${MAX_LYRIA_SECONDS}s Lyria budget`,
    );
  }
  if (targetBars % chunkBars !== 0) {
    throw new Error(
      `computeLyriaChunkBars: targetBars=${targetBars} is not divisible by chunkBars=${chunkBars}; ` +
      `targetBars must be one of {${ALLOWED_CHUNK_BARS.join(', ')}}`,
    );
  }
  return { chunkBars, repeatCount: targetBars / chunkBars };
}

/**
 * Tile cue points across `repeatCount` back-to-back copies of a chunk.
 * `chunkDurationFrames` is the per-channel sample count of the chunk WAV
 * (the FRAMES count, not bytes — same units the cue beats already use).
 * Returns the chunk unchanged when `repeatCount <= 1`.
 *
 * Uses Date.now() to bump `detected_at`, which is intentional — the
 * extended sidecar is a derived artifact and shouldn't claim the original
 * detection timestamp.
 */
export function extendCuePointsForLoop(
  chunkCues: CuePoints,
  repeatCount: number,
  chunkDurationFrames: number,
): CuePoints {
  if (repeatCount <= 1) return chunkCues;
  if (!Number.isInteger(chunkDurationFrames) || chunkDurationFrames <= 0) {
    throw new Error(
      `extendCuePointsForLoop: chunkDurationFrames must be a positive integer, got ${chunkDurationFrames}`,
    );
  }
  const beats: number[] = [];
  for (let r = 0; r < repeatCount; r++) {
    const offset = r * chunkDurationFrames;
    for (const b of chunkCues.beats) {
      beats.push(b + offset);
    }
  }
  return {
    ...chunkCues,
    beats,
    detected_at: new Date().toISOString(),
  };
}

/**
 * Splice `repeatCount` copies of `chunkPath` back-to-back into `outputPath`.
 * Wraps `concatenateWavs` for sample-accurate, no-resample concatenation.
 * The chunk is downbeat-aligned (the audio-processor trim guarantees this),
 * so back-to-back copies land on exact bar boundaries with no crossfade
 * needed. No-op when `repeatCount <= 1`.
 */
export async function spliceProcessedChunk(
  chunkPath: string,
  repeatCount: number,
  outputPath: string,
): Promise<void> {
  if (repeatCount <= 1) {
    throw new Error(`spliceProcessedChunk: repeatCount must be >= 2, got ${repeatCount}`);
  }
  await concatenateWavs([{ filePath: chunkPath, repeatCount }], outputPath);
}

/**
 * Read a WAV's per-channel frame count by parsing its RIFF header.
 * Used to convert the chunk WAV's `dataSize` into the per-channel sample
 * units that cue-point beats are expressed in.
 */
export async function getWavFrameCount(filePath: string): Promise<number> {
  const { info } = await readWavInfo(filePath);
  const bytesPerFrame = info.channels * (info.bitDepth / 8);
  if (bytesPerFrame <= 0) return 0;
  return Math.floor(info.dataSize / bytesPerFrame);
}

// Connection pool for audio generation requests
const httpAgent = new Agent({
  connections: 10,
  pipelining: 1,
  headersTimeout: 360_000,
  bodyTimeout: 360_000,
});

/**
 * Generate audio texture via Lyria 3 API
 */
export async function generateAudioTexture(
  request: AudioTextureRequest
): Promise<AudioTextureResponse> {
  // getValidAuthToken proactively refreshes a near-expiry id_token (clerk-oauth).
  const token = await getValidAuthToken();

  if (!token) {
    // Missing token → inline "needs login" for THIS action; do NOT broadcast a
    // global session-expired (that would force the modal with no network attempt).
    throw neverSignedIn();
  }

  console.log('[AudioTexture] Generating audio texture...', {
    bpm: request.bpm,
    key: request.key,
    bar_count: request.bar_count,
    time_sig: request.time_sig,
    chords: request.chords,
    description: request.description,
  });

  const timeoutMs = request.generation === 'song' ? 340_000 : 120_000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const stopped = generationSignal();

  const startTime = Date.now();

  try {
    // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
    assertOnline('gateway Lyria generate');
    const response = await fetch(`${GATEWAY_URL}${GATEWAY_ENDPOINTS.LYRIA_GENERATE}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      // The service takes whole tempos from 60 to 200; what comes back is fitted to the scene's own tempo.
      body: JSON.stringify({ ...request, bpm: Math.min(200, Math.max(60, Math.round(request.bpm))) }),
      signal: stopped ? AbortSignal.any([controller.signal, stopped]) : controller.signal,
      // @ts-expect-error - undici types not fully compatible with fetch types
      dispatcher: httpAgent,
    });

    clearTimeout(timeoutId);
    const duration = Date.now() - startTime;

    console.log('[AudioTexture] Response received', {
      status: response.status,
      duration_ms: duration
    });

    if (response.status === 401) {
      // Send auth-expired event to renderer
      try {
        const focusedWindow = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
        if (focusedWindow) {
          focusedWindow.webContents.send('auth-expired');
        }
      } catch (ipcError) {
        console.error('[AudioTexture] Failed to send auth-expired event:', ipcError);
      }
      throw signInExpired();
    }

    if (response.status === 429) {
      const errorData = await response.json() as { detail?: { message?: string } };
      throw limitReached(errorData.detail, 'Audio generation limit exceeded');
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Audio generation failed: ${response.status} - ${errorText}`);
    }

    const data = await response.json() as AudioTextureResponse;

    console.log('[AudioTexture] Generation SUCCESS', {
      duration_seconds: data.duration_seconds,
      sample_rate: data.sample_rate,
      audio_size_bytes: data.audio_content.length,
      duration_ms: duration
    });

    return data;
  } catch (error) {
    clearTimeout(timeoutId);
    const duration = Date.now() - startTime;
    console.error('[AudioTexture] Generation failed', {
      error: error instanceof Error ? error.message : String(error),
      duration_ms: duration
    });
    throw error;
  }
}

/**
 * Sniff audio container format from the first bytes of the buffer.
 * Lyria has at times returned MP3 (with C2PA watermark in an ID3 tag)
 * even when the response shape implies PCM/WAV. Hardcoding `.wav` then
 * masks the mismatch and breaks the downstream WAV-only pipeline.
 */
function detectAudioExtension(buf: Buffer): 'wav' | 'mp3' | 'flac' | 'ogg' | 'aiff' | 'unknown' {
  if (buf.length < 4) return 'unknown';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'wav';   // RIFF
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3';                       // ID3
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';                                 // MPEG sync
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return 'flac';   // fLaC
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return 'ogg';    // OggS
  if (buf[0] === 0x46 && buf[1] === 0x4f && buf[2] === 0x52 && buf[3] === 0x4d) return 'aiff';   // FORM
  return 'unknown';
}

/**
 * Save audio content to file in project directory or app data directory
 * @param subDirectory - subdirectory name (e.g., 'raw_audio', 'processed_audio')
 */
export async function saveAudioFile(
  base64Audio: string,
  projectPath: string | null,
  fileName: string,
  subDirectory: string = 'audio-textures'
): Promise<string> {
  // Determine save directory
  let saveDir: string;

  if (projectPath) {
    // Save in project directory in specified subdirectory
    const projectDir = path.dirname(projectPath);
    saveDir = path.join(projectDir, subDirectory);
  } else {
    // Fallback: Use app data directory - use consistent path for dev/prod
    saveDir = path.join(getConsistentUserDataPath(), 'audio', subDirectory);
  }

  // Ensure directory exists
  await fs.mkdir(saveDir, { recursive: true });

  // Decode base64 and sniff the actual container format
  const audioBuffer = Buffer.from(base64Audio, 'base64');
  const detected = detectAudioExtension(audioBuffer);
  const extension = detected === 'unknown' ? 'wav' : detected;

  // Generate unique filename with timestamp
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const sanitizedName = fileName.replace(/[^a-zA-Z0-9-_]/g, '_');
  const fullFileName = `${sanitizedName}_${timestamp}.${extension}`;
  const filePath = path.join(saveDir, fullFileName);

  await fs.writeFile(filePath, audioBuffer);

  console.log('[AudioTexture] Saved audio file:', {
    path: filePath,
    size_bytes: audioBuffer.length,
    detected_format: detected,
    subDirectory
  });

  return filePath;
}

/**
 * Result of running the audio tool `trim` command.
 *
 * `cuePoints` is the parsed sidecar; null when the processor didn't emit
 * detection data (older binary, fallback path, etc.). The `trim` event
 * shape from the processor is `{ type:"trim", success, output,
 * detected_bpm, output_beats[], downbeat_sample, sample_rate,
 * input_beats[], input_start_sample, ... }`.
 *
 * `rawCuePoints` mirrors the same beats but in INPUT-file sample
 * coordinates — used by the audio-texture trim editor to render snap
 * targets over the un-trimmed waveform without re-running detection.
 * Null on older processor binaries lacking `input_beats`.
 */
export interface ProcessAudioResult {
  success: boolean;
  error?: string;
  cuePoints?: CuePoints | null;
  rawCuePoints?: CuePoints | null;
  inputStartSample?: number | null;
}

/**
 * Translate a processor `trim` event into a validated CuePoints sidecar.
 * Returns null if the event lacks the new fields (older processor build)
 * or fails schema validation.
 */
function trimEventToCuePoints(event: Record<string, unknown>): CuePoints | null {
  const sampleRate = typeof event.sample_rate === 'number' ? event.sample_rate : null;
  const beats = Array.isArray(event.output_beats) ? event.output_beats : null;
  if (sampleRate === null || beats === null) return null;

  const downbeatSample = typeof event.downbeat_sample === 'number'
    ? event.downbeat_sample
    : (beats.length > 0 && typeof beats[0] === 'number' ? (beats[0] as number) : 0);
  const detectedBpm = typeof event.detected_bpm === 'number' ? event.detected_bpm : null;

  const candidate: CuePoints = {
    schema: CUE_POINTS_SCHEMA_VERSION,
    sample_rate: sampleRate,
    detected_bpm: detectedBpm,
    downbeat_sample: downbeatSample,
    beats: beats.filter((b): b is number => typeof b === 'number' && Number.isInteger(b) && b >= 0),
    detected_at: new Date().toISOString(),
  };

  const parsed = CuePointsSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Translate the same processor `trim` event into RAW-domain cue points —
 * the same beats in INPUT-file sample coordinates. Used to seed the audio-
 * texture trim editor's snap targets so the user can drag the trim window
 * across the un-trimmed waveform without a second pass of beat detection.
 */
function trimEventToRawCuePoints(event: Record<string, unknown>): CuePoints | null {
  const sampleRate = typeof event.sample_rate === 'number' ? event.sample_rate : null;
  const beats = Array.isArray(event.input_beats) ? event.input_beats : null;
  if (sampleRate === null || beats === null) return null;

  const inputStart = typeof event.input_start_sample === 'number'
    ? event.input_start_sample
    : 0;
  const detectedBpm = typeof event.detected_bpm === 'number' ? event.detected_bpm : null;

  const candidate: CuePoints = {
    schema: CUE_POINTS_SCHEMA_VERSION,
    sample_rate: sampleRate,
    detected_bpm: detectedBpm,
    downbeat_sample: inputStart,
    beats: beats.filter((b): b is number => typeof b === 'number' && Number.isInteger(b) && b >= 0),
    detected_at: new Date().toISOString(),
  };

  const parsed = CuePointsSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Scan the stdout of a processor invocation for the trim success event.
 * Returns null if no parseable trim event is present.
 */
function findTrimEvent(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      if (event.type === 'trim' && event.success === true) return event;
    } catch {
      // Not JSON or partial — ignore
    }
  }
  return null;
}

/**
 * Process audio file for downbeat detection and bar-aligned trimming.
 * Calls the audio-tool binary directly (DeclarAgent retired in Commit D).
 */
export async function processAudio(
  inputPath: string,
  outputPath: string,
  bpm: number,
  bars: number,
  meter: number = 4
): Promise<ProcessAudioResult> {
  const processorBinary = AudioToolInstallerService.getBinaryPath();
  return processAudioDirect(processorBinary, inputPath, outputPath, bpm, bars, meter);
}

/**
 * Direct spawn fallback for audio processing (used when DeclarAgent is unavailable).
 */
function processAudioDirect(
  binaryPath: string,
  inputPath: string,
  outputPath: string,
  bpm: number,
  bars: number,
  meter: number
): Promise<ProcessAudioResult> {
  return new Promise((resolve) => {
    const args = [
      'trim',
      '--input', inputPath,
      '--output', outputPath,
      '--bpm', bpm.toString(),
      '--bars', bars.toString(),
      '--meter', meter.toString(),
    ];

    console.log('[AudioTexture] Running audio processor (direct):', {
      binary: binaryPath,
      args: args.join(' ')
    });

    // Strip env vars that break PyInstaller NumPy bundles
    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;

    const proc = spawn(binaryPath, args, { env: cleanEnv });
    let stderr = '';
    let stdoutBuffer = '';

    proc.stdout.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stdoutBuffer += chunk;
      // Stream-log each complete line for visibility
      const lines = chunk.split('\n');
      for (const line of lines) {
        if (line.trim()) {
          try {
            const event = JSON.parse(line);
            console.log('[AudioTexture] Processor event:', event);
          } catch {
            console.log('[AudioTexture] Processor:', line);
          }
        }
      }
    });

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
      console.error('[AudioTexture] Processor stderr:', data.toString());
    });

    proc.on('close', (code) => {
      if (code === 0) {
        // Extract cue points from the buffered stdout. Older processor
        // builds will lack output_beats / detected_bpm — trimEventToCuePoints
        // returns null in that case.
        const trimEvent = findTrimEvent(stdoutBuffer);
        const cuePoints = trimEvent ? trimEventToCuePoints(trimEvent) : null;
        const rawCuePoints = trimEvent ? trimEventToRawCuePoints(trimEvent) : null;
        const inputStartSample = trimEvent && typeof trimEvent.input_start_sample === 'number'
          ? trimEvent.input_start_sample
          : null;
        console.log('[AudioTexture] Audio processing completed successfully');
        resolve({ success: true, cuePoints, rawCuePoints, inputStartSample });
      } else {
        const error = stderr || `Process exited with code ${code}`;
        console.error('[AudioTexture] Audio processing failed:', error);
        resolve({ success: false, error });
      }
    });

    proc.on('error', (err) => {
      console.error('[AudioTexture] Failed to spawn audio processor:', err);
      resolve({ success: false, error: err.message });
    });
  });
}

/**
 * Sample-precise re-trim of a raw audio file. Drives the audio-texture
 * trim-editor "Commit" button — the user has chosen a new
 * `[start_sample, start_sample + duration_samples)` slice and wants the
 * processed clip swapped to it.
 *
 * Spawns the bundled audio-tool binary directly (no DeclarAgent —
 * the existing `process_audio.yaml` plan is wired for bars-based trimming
 * and re-using it for sample-precise overrides would require a second
 * plan; the direct spawn is simpler and the only cost is a one-shot
 * subprocess start).
 */
export interface TrimRangeBySamplesOptions {
  inputPath: string;
  outputPath: string;
  startSample: number;
  durationSamples: number;
}

export interface TrimRangeBySamplesResult {
  success: boolean;
  error?: string;
}

export function trimRangeBySamples(
  options: TrimRangeBySamplesOptions
): Promise<TrimRangeBySamplesResult> {
  const { inputPath, outputPath, startSample, durationSamples } = options;
  const binaryPath = AudioToolInstallerService.getBinaryPath();

  return new Promise((resolve) => {
    // BPM/meter are required by the CLI but unused on the sample-override
    // path (start/duration come from --start-sample / --duration-samples).
    // 120 / 4 are conventional placeholders.
    const args = [
      'trim-range',
      '--input', inputPath,
      '--output', outputPath,
      '--bpm', '120',
      '--meter', '4',
      '--start-sample', String(Math.trunc(startSample)),
      '--duration-samples', String(Math.trunc(durationSamples)),
    ];

    console.log('[AudioTexture] Running trim-range (sample-precise):', {
      binary: binaryPath,
      args: args.join(' '),
    });

    // Strip env vars that break PyInstaller NumPy bundles (mirrors processAudioDirect).
    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;

    const proc = spawn(binaryPath, args, { env: cleanEnv });
    let stderr = '';
    let stdout = '';

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', (code) => {
      if (code === 0) {
        console.log('[AudioTexture] trim-range completed:', stdout.trim().split('\n').pop());
        resolve({ success: true });
      } else {
        const error = stderr || `Process exited with code ${code}`;
        console.error('[AudioTexture] trim-range failed:', error);
        resolve({ success: false, error });
      }
    });
    proc.on('error', (err) => {
      console.error('[AudioTexture] Failed to spawn trim-range:', err);
      resolve({ success: false, error: err.message });
    });
  });
}

// Path portability helpers moved to the LIGHT audio-path-utils.ts module so
// export/import services can use them without loading this file's heavy
// import chain (audio-tool-installer → electron-store breaks under jest).
// Imported for this file's own save paths AND re-exported so existing
// callers are unchanged.
import { toRelativePath, resolveAudioPath } from './audio-path-utils';
export { toRelativePath, resolveAudioPath };

/**
 * Combined: Generate, save raw audio, process, and save processed audio.
 *
 * `request.bar_count` is the **chunk** size the caller has chosen for the
 * Lyria request (typically the result of `computeLyriaChunkBars`). When
 * `targetBars` exceeds the chunk, the trimmed chunk is spliced in place
 * to produce a final processed WAV that is exactly `targetBars` long. The
 * intermediate chunk file is deleted on success.
 *
 * @param projectId - Project UUID for filename (first 6 chars used)
 * @param sceneId - Scene UUID for filename (first 6 chars used, or 'global')
 * @param targetBars - The scene's bar length. Defaults to `request.bar_count`
 *                    (no splice) when omitted, preserving the pre-splice
 *                    behavior for any caller that hasn't been updated.
 */
export async function generateAndSaveAudioTexture(
  request: AudioTextureRequest,
  projectPath: string | null,
  projectId?: string,
  sceneId?: string,
  targetBars?: number,
): Promise<AudioTextureResult> {
  try {
    // Generate audio via API
    const response = await generateAudioTexture(request);

    // Create descriptive filename from request with project/scene slugs
    const projectSlug = projectId?.substring(0, 6) || 'unbound';
    const sceneSlug = sceneId?.substring(0, 6) || 'global';
    const keySlug = request.key.replace(/\s+/g, '-').toLowerCase();
    const baseFileName = `texture_${projectSlug}_${sceneSlug}_${keySlug}_${request.bpm}bpm`;

    // Get project directory for relative path conversion
    const projectDir = projectPath ? path.dirname(projectPath) : null;

    // Save RAW audio to raw_audio/ subdirectory
    const rawFilePath = await saveAudioFile(
      response.audio_content,
      projectPath,
      baseFileName,
      'raw_audio'
    );

    console.log('[AudioTexture] Raw audio saved:', rawFilePath);

    // Lyria 4 songs return full authored tracks (45s–5min); skip 30s chunk splicing.
    if (request.generation === 'song') {
      return {
        success: true,
        rawFilePath,
        processedFilePath: rawFilePath,
        fileName: path.basename(rawFilePath),
        audio_usage_info: response.audio_usage_info,
        generation: 'song',
        model: response.model ?? null,
        songPlan: response.song_plan ?? null,
        promptUsed: response.prompt_used,
        durationSeconds: response.measured_seconds ?? response.requested_seconds ?? response.duration_seconds,
      };
    }

    // Determine processed output path
    let processedDir: string;
    if (projectPath) {
      const projectDir = path.dirname(projectPath);
      processedDir = path.join(projectDir, 'processed_audio');
    } else {
      // Use consistent path for dev/prod
      processedDir = path.join(getConsistentUserDataPath(), 'audio', 'processed_audio');
    }

    // Ensure processed directory exists
    await fs.mkdir(processedDir, { recursive: true });

    // Process the audio (downbeat detection + bar-aligned trimming)
    const chunkBars = request.bar_count || 4;
    const tool = barsForTheTool(chunkBars, request.time_sig);
    // Default targetBars to chunkBars to preserve legacy single-chunk behavior
    // for any caller that doesn't pass `targetBars`.
    const effectiveTargetBars = targetBars && targetBars > chunkBars ? targetBars : chunkBars;
    const repeatCount = Math.max(1, Math.floor(effectiveTargetBars / chunkBars));

    // The chunk WAV: result of audio-processor trim. Final spliced output
    // (when repeatCount > 1) replaces this; the chunk is deleted on success.
    const rawBaseName = path.basename(rawFilePath, '.wav');
    const chunkFilePath = repeatCount > 1
      ? path.join(processedDir, `${rawBaseName}_processed_chunk.wav`)
      : path.join(processedDir, `${rawBaseName}_processed.wav`);

    const processResult = await processAudio(
      rawFilePath,
      chunkFilePath,
      request.bpm,
      tool.bars,
      tool.meter
    );

    console.log('[AudioTexture] Processing result:', {
      success: processResult.success,
      error: processResult.error ?? null,
      inputPath: rawFilePath,
      outputPath: chunkFilePath,
      targetBpm: request.bpm,
      chunkBars,
      targetBars: effectiveTargetBars,
      repeatCount,
      timeSignature: request.time_sig,
    });

    if (!processResult.success) {
      console.error('[AudioTexture] Processing failed:', processResult.error);
      // Return raw file path (as relative) even if processing fails
      const relativeRawPath = toRelativePath(rawFilePath, projectDir);
      return {
        success: true,
        rawFilePath: relativeRawPath,
        error: `Processing failed: ${processResult.error}. Raw audio saved.`,
        audio_usage_info: response.audio_usage_info,
        cuePoints: null,
        rawCuePoints: null,
        inputStartSample: null,
      };
    }

    // Splice when the scene needs more bars than fit in a single Lyria call.
    // The legacy engine's deck loop region would still loop a short clip in playback,
    // but per-layer rendering, layer_stems hashing, and the trim-editor scrub
    // length all rely on the on-disk file matching the scene loop.
    let finalProcessedPath = chunkFilePath;
    let finalCuePoints = processResult.cuePoints ?? null;
    if (repeatCount > 1) {
      finalProcessedPath = path.join(processedDir, `${rawBaseName}_processed.wav`);
      try {
        await spliceProcessedChunk(chunkFilePath, repeatCount, finalProcessedPath);
        if (finalCuePoints) {
          const chunkFrames = await getWavFrameCount(chunkFilePath);
          finalCuePoints = extendCuePointsForLoop(finalCuePoints, repeatCount, chunkFrames);
        }
        // Best-effort cleanup of the intermediate chunk. A leaked file is
        // harmless (it's in processed_audio/ which the user can clear) but
        // we don't want to fail the whole generate on an unlink error.
        await fs.unlink(chunkFilePath).catch((unlinkErr) => {
          console.warn('[AudioTexture] Failed to remove intermediate chunk:', unlinkErr);
        });
        console.log('[AudioTexture] Spliced chunk to target bars:', {
          chunkBars,
          targetBars: effectiveTargetBars,
          repeatCount,
          finalPath: finalProcessedPath,
        });
      } catch (spliceErr) {
        console.error('[AudioTexture] Splice failed:', spliceErr);
        // Splice failed — fall back to the chunk WAV. The legacy engine will still
        // auto-loop it inside the deck loop region; the user keeps usable
        // audio rather than a broken generate.
        finalProcessedPath = chunkFilePath;
      }
    }

    console.log('[AudioTexture] Processed audio saved:', finalProcessedPath);

    // Convert to relative paths for database storage (portable across folder moves)
    const relativeRawPath = toRelativePath(rawFilePath, projectDir);
    const relativeProcessedPath = toRelativePath(finalProcessedPath, projectDir);

    console.log('[AudioTexture] Relative paths for storage:', {
      raw: relativeRawPath,
      processed: relativeProcessedPath,
      cuePointsBeats: finalCuePoints?.beats.length ?? 0,
      rawCuePointsBeats: processResult.rawCuePoints?.beats.length ?? 0,
    });

    return {
      success: true,
      rawFilePath: relativeRawPath,
      processedFilePath: relativeProcessedPath,
      fileName: path.basename(finalProcessedPath),
      audio_usage_info: response.audio_usage_info,
      cuePoints: finalCuePoints,
      rawCuePoints: processResult.rawCuePoints ?? null,
      inputStartSample: processResult.inputStartSample ?? null,
    };
  } catch (error) {
    console.error('[AudioTexture] generateAndSaveAudioTexture failed:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      refused: refusalOf(error) ?? undefined,
    };
  }
}
