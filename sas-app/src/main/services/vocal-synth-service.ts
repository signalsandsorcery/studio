/**
 * Vocal Synth Service — speech forced onto MIDI pitches.
 *
 * Two subprocess stages, both offline:
 *
 *   1. Speak each syllable on its own with the OS speech synthesiser
 *      (macOS `say`, Windows SAPI via PowerShell). Rendering syllables
 *      SEPARATELY is deliberate: it removes the need for a forced aligner
 *      entirely, because each fragment's boundaries are known by construction.
 *      The cost is coarticulation, which for this instrument reads as
 *      robotic — the intended effect, not a defect.
 *
 *   2. Hand the fragments to `sas-audio-tool vox`, which uses WORLD to replace
 *      each one's F0 with the requested note while keeping the speaker's
 *      spectral envelope, stretching only the vowel nucleus so consonants keep
 *      their natural rate, and placing every syllable at its exact sample
 *      offset.
 *
 * The voice roster is the OPERATING SYSTEM's, so it differs per platform and
 * per machine — it is enumerated at runtime and never hardcoded.
 *
 * Subprocess scaffolding mirrors the other audio-tool wrappers: JSON stdout
 * parsing, stderr as last-resort fallback, and spawn with `shell: false` so
 * user text is never concatenated into a command line.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AudioToolInstallerService } from './audio-tool-installer';
import {
  engineBinaryPath,
  installedModelVoices,
  resolveModelVoice,
} from './vocal-model-installer';

export interface VocalSyllableSpec {
  text: string;
  midi: number;
  startSec: number;
  durSec: number;
  formantWarp?: number;
  breath?: number;
  jitter?: number;
  /** lock = sung (default) · natural = spoken, transposed · contour = between. */
  pitchMode?: 'lock' | 'natural' | 'contour';
  /** contour only: 0 = lock, 1 = full speech contour. */
  contourDepth?: number;
  /** natural only: semitones the kept contour is shifted by. */
  transposeSemitones?: number;
  /**
   * fill = stretch the vowel to the slot (default) · natural = spoken rate ·
   * vowel = fill, but deep compression keeps onset consonants and drops the
   * tail instead of chipmunking uniformly.
   */
  timeMode?: 'fill' | 'natural' | 'vowel';
  /** Per-syllable accent, 0-4. Relative WITHIN a lane (lanes peak-normalize). */
  gain?: number;
  /** Play the fragment reversed (an exhale becomes an inhale). */
  reverse?: boolean;
  /** 'inhale' renders the raw fragment as breath — no analysis, no pitch. */
  kind?: 'syllable' | 'inhale';
  // --- spec v3: the expression engine ---------------------------------------
  /** Pitch approach time-constant in ms. 0 = hard autotune lock (default). */
  retuneMs?: number;
  /** Onset approach from this many cents below — phrase-entry scoops. */
  scoopCents?: number;
  scoopMs?: number;
  /** Glide in from the previous note (legato); omit for a fresh entrance. */
  legatoFromMidi?: number;
  /** Slow seeded intonation wander, in cents. */
  driftCents?: number;
  /** Vibrato — onsets late into sustained notes, coupled loudness wobble. */
  vibrato?: {
    rateHz?: number;
    depthCents?: number;
    onsetMs?: number;
    riseMs?: number;
    ampDepth?: number;
    phaseDeg?: number;
  };
  /** Loudness shape over the syllable. */
  envelope?: 'none' | 'swell' | 'fall' | 'accent';
  /** Time-varying breathiness [start, end] — breathy onsets, aspirated tails. */
  breathiness?: [number, number];
  /** Melisma: several pitch targets inside ONE syllable's vowel. */
  pitches?: Array<{ midi: number; durSec: number }>;
  /** 'nucleus' puts the VOWEL on the beat; consonants lean in early. */
  align?: 'start' | 'nucleus';
  /** Trained-singer resonance (~2.9 kHz), 0..1. Voiced frames only. */
  singersFormant?: number;
  /** Spectral brightness tilt, -1..1 (±6 dB/oct about 1 kHz, clamped). */
  tilt?: number;
  /**
   * Whole word this syllable belongs to plus a per-instance id. Consecutive
   * syllables sharing a wordId are synthesized as ONE utterance and f0-gap
   * sliced by the binary, so within-word coarticulation survives.
   */
  word?: string;
  wordId?: number;
}

export interface RenderVocalLineRequest {
  syllables: VocalSyllableSpec[];
  ttsVoice?: string;
  durationSec: number;
  /** Per-lane decorrelation: seeded pitch/timing/vibrato-phase offsets. */
  humanize?: {
    seed?: number;
    pitchCents?: number;
    timingMs?: number;
    vibratoJitter?: number;
  };
}

export interface RenderVocalLineResult {
  filePath: string;
  durationSec: number;
  unvoicedIndices: number[];
}

export interface SystemVoice {
  name: string;
  locale?: string;
}

/** Spec-format version written to the binary (which rejects anything newer). */
const SPEC_VERSION = 3;
/** Speech-synthesis sample rate. The engine resamples on clip import. */
const TTS_SAMPLE_RATE = 44100;
/** How many `say`/SAPI processes to run at once. */
const TTS_CONCURRENCY = 8;
/** A pathological request should fail fast, not fork a thousand processes. */
const MAX_SYLLABLES = 2048;
const TTS_TIMEOUT_MS = 15000;
/** Model engines load ~100MB ONNX per spawn — allow more headroom. */
const MODEL_TTS_TIMEOUT_MS = 30000;
const VOX_TIMEOUT_MS = 120000;

export class VocalSynthError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'VocalSynthError';
  }
}

// ---------------------------------------------------------------------------
// TTS backends
// ---------------------------------------------------------------------------

export interface TtsBackend {
  readonly platform: string;
  listVoices(): Promise<SystemVoice[]>;
  /** Speak `text` to `outPath` as a 16-bit PCM WAV at TTS_SAMPLE_RATE. */
  speak(text: string, outPath: string, voice?: string): Promise<void>;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // shell: false — arguments are passed as an array and never concatenated,
    // so syllable text containing shell metacharacters is inert.
    const child = spawn(cmd, args, {
      shell: false,
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new VocalSynthError(`${cmd} timed out after ${timeoutMs}ms`, 'TTS_TIMEOUT'));
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new VocalSynthError(`${cmd} failed to start: ${err.message}`, 'TTS_SPAWN_FAILED'));
    });
    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Parse `say -v '?'` output.
 *
 * Exported because the shape is deceptively awkward: a voice name may contain
 * spaces and nested parentheses ("Good News", "Eddy (English (UK))"), so the
 * line cannot be split on whitespace — the locale token is the anchor.
 */
export function parseSayVoices(stdout: string): SystemVoice[] {
  const voices: SystemVoice[] = [];
  for (const line of stdout.split('\n')) {
    // "Zarvox              en_US    # Hello! ..." but ALSO
    // "Eddy (English (UK)) en_GB    # Hello! ..." — a name long enough to fill
    // the column leaves a SINGLE space, so this cannot require two. The lazy
    // name group plus the anchored locale + '#' still bind correctly: the
    // engine backtracks until a real locale token is found.
    const m = /^(.+?)\s+([a-z]{2}_[A-Z]{2})\s+#/.exec(line);
    if (m) voices.push({ name: m[1].trim(), locale: m[2] });
  }
  return voices;
}

/**
 * macOS. `say --file-format=WAVE --data-format=LEI16@44100` writes a WAV
 * directly, so nothing has to be transcoded before WORLD sees it.
 */
export class MacSayBackend implements TtsBackend {
  readonly platform = 'darwin';

  async listVoices(): Promise<SystemVoice[]> {
    const { code, stdout } = await run('say', ['-v', '?'], TTS_TIMEOUT_MS);
    if (code !== 0) return [];
    return parseSayVoices(stdout);
  }

  async speak(text: string, outPath: string, voice?: string): Promise<void> {
    const args = ['--file-format=WAVE', `--data-format=LEI16@${TTS_SAMPLE_RATE}`, '-o', outPath];
    if (voice) args.push('-v', voice);
    // `--` so a syllable beginning with a hyphen is not parsed as a flag.
    args.push('--', text);
    const { code, stderr } = await run('say', args, TTS_TIMEOUT_MS);
    if (code !== 0) {
      throw new VocalSynthError(`say failed (${code}): ${stderr.trim()}`, 'TTS_FAILED');
    }
  }
}

/**
 * Windows. System.Speech writes 16-bit PCM WAV via SetOutputToWaveFile.
 *
 * The script reads its inputs from ENVIRONMENT VARIABLES rather than having
 * them interpolated into the source, so no user text ever becomes PowerShell
 * code.
 */
export class WindowsSapiBackend implements TtsBackend {
  readonly platform = 'win32';

  private static readonly LIST_SCRIPT = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    '$s.GetInstalledVoices() | ForEach-Object {',
    '  $i = $_.VoiceInfo;',
    '  Write-Output ($i.Name + [char]9 + $i.Culture.Name)',
    '}',
  ].join('\n');

  private static readonly SPEAK_SCRIPT = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    'if ($env:SAS_TTS_VOICE) { try { $s.SelectVoice($env:SAS_TTS_VOICE) } catch {} }',
    '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(' +
      `${TTS_SAMPLE_RATE}, ` +
      '[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, ' +
      '[System.Speech.AudioFormat.AudioChannel]::Mono);',
    '$s.SetOutputToWaveFile($env:SAS_TTS_OUT, $fmt);',
    '$s.Speak($env:SAS_TTS_TEXT);',
    '$s.Dispose()',
  ].join('\n');

  private ps(script: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunResult> {
    return run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      timeoutMs,
      env,
    );
  }

  async listVoices(): Promise<SystemVoice[]> {
    const { code, stdout } = await this.ps(WindowsSapiBackend.LIST_SCRIPT, {}, TTS_TIMEOUT_MS);
    if (code !== 0) return [];
    const voices: SystemVoice[] = [];
    for (const line of stdout.split('\n')) {
      const [name, locale] = line.split('\t');
      if (name?.trim()) voices.push({ name: name.trim(), locale: locale?.trim() || undefined });
    }
    return voices;
  }

  async speak(text: string, outPath: string, voice?: string): Promise<void> {
    const env: NodeJS.ProcessEnv = { SAS_TTS_TEXT: text, SAS_TTS_OUT: outPath };
    if (voice) env.SAS_TTS_VOICE = voice;
    const { code, stderr } = await this.ps(WindowsSapiBackend.SPEAK_SCRIPT, env, TTS_TIMEOUT_MS);
    if (code !== 0) {
      throw new VocalSynthError(`SAPI failed (${code}): ${stderr.trim()}`, 'TTS_FAILED');
    }
  }
}

let cachedBackend: TtsBackend | null | undefined;

function getBackend(): TtsBackend | null {
  if (cachedBackend !== undefined) return cachedBackend;
  cachedBackend =
    process.platform === 'darwin'
      ? new MacSayBackend()
      : process.platform === 'win32'
        ? new WindowsSapiBackend()
        : null;
  return cachedBackend;
}

/** Swap the backend (tests). Pass `undefined` to restore platform detection. */
export function __setBackendForTests(backend: TtsBackend | null | undefined): void {
  cachedBackend = backend;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function listSystemVoices(userDataDir?: string): Promise<SystemVoice[]> {
  const backend = getBackend();
  let os: SystemVoice[] = [];
  if (backend) {
    try {
      os = await backend.listVoices();
    } catch {
      // A missing or broken speech subsystem is not worth failing a panel
      // over; an empty roster degrades to "Default voice".
    }
  }
  // Installed model voices join the roster AFTER the system's — the system
  // remains the default, and an uninstalled model simply is not offered.
  const models: SystemVoice[] = userDataDir
    ? installedModelVoices(userDataDir).map((v) => ({ name: v.id, locale: v.family }))
    : [];
  return [...os, ...models];
}

/** Model-voice ids are namespaced so they can never collide with OS names. */
function isModelVoiceId(voice: string | undefined): boolean {
  return !!voice && (voice.startsWith('piper:') || voice.startsWith('kokoro:'));
}

/**
 * Speak one syllable through the downloaded sherpa-onnx engine. Args proven
 * against v1.13.6 on 2026-08-19 for both families.
 */
async function sherpaSpeak(
  userDataDir: string,
  voiceId: string,
  text: string,
  outPath: string,
): Promise<void> {
  const resolved = resolveModelVoice(userDataDir, voiceId);
  if (!resolved) {
    throw new VocalSynthError(`Voice ${voiceId} is not installed`, 'MODEL_VOICE_MISSING');
  }
  const bin = engineBinaryPath(userDataDir);
  const args: string[] = [];
  if (resolved.family === 'piper') {
    const onnx = resolved.def.expectFiles.find((f) => f.endsWith('.onnx')) as string;
    args.push(
      `--vits-model=${path.join(resolved.dir, onnx)}`,
      `--vits-tokens=${path.join(resolved.dir, 'tokens.txt')}`,
      `--vits-data-dir=${path.join(resolved.dir, 'espeak-ng-data')}`,
    );
  } else {
    args.push(
      `--kokoro-model=${path.join(resolved.dir, 'model.int8.onnx')}`,
      `--kokoro-voices=${path.join(resolved.dir, 'voices.bin')}`,
      `--kokoro-tokens=${path.join(resolved.dir, 'tokens.txt')}`,
      `--kokoro-data-dir=${path.join(resolved.dir, 'espeak-ng-data')}`,
      '--num-threads=4',
      `--sid=${resolved.sid ?? 0}`,
    );
  }
  args.push(`--output-filename=${outPath}`, '--', text);
  const { code, stderr } = await run(bin, args, MODEL_TTS_TIMEOUT_MS);
  if (code !== 0 || !fs.existsSync(outPath)) {
    throw new VocalSynthError(
      `sherpa-onnx failed (${code}) for ${voiceId}: ${stderr.slice(0, 300)}`,
      'MODEL_TTS_FAILED',
    );
  }
}

/** Run `items` through `fn` with at most `limit` in flight, preserving order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * The spec JSON handed to `sas-audio-tool vox`.
 *
 * EVERY request field must be mapped here explicitly — this whitelist is the
 * one silent-drop point in the chain: a field can typecheck at every layer and
 * simply never reach the binary. Exported pure so the round-trip test asserts
 * the mapping directly, with no processes and no mocks.
 */
export interface SynthWav {
  path: string;
  /** Set when this syllable is one f0-gap slice of a whole-word utterance. */
  segment?: { count: number; index: number };
}

export function buildVoxSpec(
  request: RenderVocalLineRequest,
  wavPaths: SynthWav[],
): {
  specVersion: number;
  sampleRate: number;
  durationSec: number;
  syllables: Array<Record<string, unknown>>;
} {
  return {
    specVersion: SPEC_VERSION,
    sampleRate: TTS_SAMPLE_RATE,
    durationSec: request.durationSec,
    // Optional v3 objects (vibrato, breathiness, pitches, wavSegment,
    // humanize) are emitted ONLY when requested: the binary treats a present
    // vibrato object as "vibrato on" with sensible defaults, so an
    // unconditional empty object would turn vibrato on for everyone.
    ...(request.humanize
      ? {
          humanize: {
            seed: request.humanize.seed ?? 1,
            pitchCents: request.humanize.pitchCents ?? 0,
            timingMs: request.humanize.timingMs ?? 0,
            vibratoJitter: request.humanize.vibratoJitter ?? 0,
          },
        }
      : {}),
    syllables: request.syllables.map((syl, i) => ({
      wav: wavPaths[i].path,
      midi: syl.midi,
      startSec: syl.startSec,
      durSec: syl.durSec,
      formantWarp: syl.formantWarp ?? 1,
      breath: syl.breath ?? 0,
      jitter: syl.jitter ?? 0,
      pitchMode: syl.pitchMode ?? 'lock',
      contourDepth: syl.contourDepth ?? 1,
      transposeSemitones: syl.transposeSemitones ?? 0,
      timeMode: syl.timeMode ?? 'fill',
      gain: syl.gain ?? 1,
      reverse: syl.reverse ?? false,
      kind: syl.kind ?? 'syllable',
      retuneMs: syl.retuneMs ?? 0,
      scoopCents: syl.scoopCents ?? 0,
      scoopMs: syl.scoopMs ?? 120,
      legatoFromMidi: syl.legatoFromMidi ?? -1,
      driftCents: syl.driftCents ?? 0,
      envelope: syl.envelope ?? 'none',
      align: syl.align ?? 'start',
      singersFormant: syl.singersFormant ?? 0,
      tilt: syl.tilt ?? 0,
      ...(syl.vibrato
        ? {
            vibrato: {
              rateHz: syl.vibrato.rateHz ?? 5.2,
              depthCents: syl.vibrato.depthCents ?? 40,
              onsetMs: syl.vibrato.onsetMs ?? 350,
              riseMs: syl.vibrato.riseMs ?? 250,
              ampDepth: syl.vibrato.ampDepth ?? 0.12,
              phaseDeg: syl.vibrato.phaseDeg ?? 0,
            },
          }
        : {}),
      ...(syl.breathiness ? { breathiness: syl.breathiness } : {}),
      ...(syl.pitches && syl.pitches.length > 0 ? { pitches: syl.pitches } : {}),
      ...(wavPaths[i].segment ? { wavSegment: wavPaths[i].segment } : {}),
    })),
  };
}

/**
 * Groups consecutive syllables that share a wordId into single synth units.
 * Pure and exported for direct testing: the grouping decides both what the
 * TTS speaks (whole words when possible) and the wavSegment slice map.
 */
export function planSynthUnits(
  syllables: VocalSyllableSpec[],
): Array<{ text: string; indices: number[] }> {
  const units: Array<{ text: string; indices: number[] }> = [];
  for (let i = 0; i < syllables.length; i++) {
    const syl = syllables[i];
    const groupable =
      syl.word !== undefined && syl.wordId !== undefined && syl.kind !== 'inhale';
    const prev = i > 0 ? syllables[i - 1] : undefined;
    const prevGroupable =
      prev !== undefined && prev.word !== undefined && prev.wordId !== undefined &&
      prev.kind !== 'inhale';
    if (groupable && prevGroupable && prev.wordId === syl.wordId && units.length > 0) {
      units[units.length - 1].indices.push(i);
    } else {
      units.push({ text: groupable ? (syl.word as string) : syl.text, indices: [i] });
    }
  }
  return units;
}

export async function renderVocalLine(
  request: RenderVocalLineRequest,
  outputDir: string,
  userDataDir?: string,
): Promise<RenderVocalLineResult> {
  const backend = getBackend();

  // Route by voice id: 'piper:*' / 'kokoro:*' go to the downloaded engine;
  // anything else is an OS voice. A model voice that is NOT installed falls
  // back to the OS default — the render succeeds and the caller can see the
  // roster no longer offers that voice.
  let ttsVoice = request.ttsVoice;
  let useModelVoice = isModelVoiceId(ttsVoice) && !!userDataDir;
  if (isModelVoiceId(ttsVoice) && userDataDir && !resolveModelVoice(userDataDir, ttsVoice as string)) {
    console.warn(`[VocalSynth] Voice ${ttsVoice} not installed — falling back to the system default`);
    ttsVoice = undefined;
    useModelVoice = false;
  }

  if (!useModelVoice && !backend) {
    throw new VocalSynthError(
      `No system speech synthesiser on ${process.platform}. Text2Voice needs macOS or Windows.`,
      'TTS_UNAVAILABLE',
    );
  }
  if (!request.syllables || request.syllables.length === 0) {
    throw new VocalSynthError('No syllables to render.', 'EMPTY_REQUEST');
  }
  if (request.syllables.length > MAX_SYLLABLES) {
    throw new VocalSynthError(
      `Too many syllables (${request.syllables.length} > ${MAX_SYLLABLES}).`,
      'TOO_MANY_SYLLABLES',
    );
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-vox-'));
  try {

    // --- stage 1: speak each unit (a syllable, or a whole word) ------------
    // Identical (voice, text) pairs are spoken ONCE and reused: a sung phrase
    // repeats syllables constantly and every spawn costs ~100ms.
    // The map holds the IN-FLIGHT PROMISE, inserted synchronously before the
    // first await. Caching the resolved path instead deduplicates nothing:
    // TTS_CONCURRENCY workers all miss before the first one finishes writing,
    // so an eight-slot line would fork eight processes for three distinct
    // syllables.
    const cache = new Map<string, Promise<string>>();
    // Model engines re-load their ONNX per spawn: cap their parallelism below
    // the cheap OS synthesiser's (kokoro at 4 threads x too many workers would
    // thrash the machine mid-session).
    const concurrency = !useModelVoice
      ? TTS_CONCURRENCY
      : (ttsVoice as string).startsWith('kokoro:')
        ? 2
        : 4;
    const units = planSynthUnits(request.syllables);
    const unitPaths = await mapLimit(units, concurrency, async (unit, i) => {
      // NUL separator: a voice name cannot contain one, so ('A','bc') and
      // ('Ab','c') can never collide on the same key.
      const key = `${ttsVoice ?? ''}\u0000${unit.text}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const out = path.join(work, `syl_${i}.wav`);
      const pending = useModelVoice
        ? sherpaSpeak(userDataDir as string, ttsVoice as string, unit.text, out).then(() => out)
        : (backend as TtsBackend).speak(unit.text, out, ttsVoice).then(() => out);
      cache.set(key, pending);
      return pending;
    });

    // Expand unit paths back to per-syllable entries with their slice map.
    const wavPaths: SynthWav[] = new Array<SynthWav>(request.syllables.length);
    units.forEach((unit, u) => {
      unit.indices.forEach((sylIdx, k) => {
        wavPaths[sylIdx] =
          unit.indices.length > 1
            ? { path: unitPaths[u], segment: { count: unit.indices.length, index: k } }
            : { path: unitPaths[u] };
      });
    });

    // --- stage 2: force each syllable onto its note ------------------------
    const spec = buildVoxSpec(request, wavPaths);
    const specPath = path.join(work, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(spec));

    fs.mkdirSync(outputDir, { recursive: true });
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const outPath = path.join(outputDir, `vox-${stamp}.wav`);

    const binary = AudioToolInstallerService.getBinaryPath();
    const { code, stdout, stderr } = await run(
      binary,
      ['vox', '--spec', specPath, '--output', outPath],
      VOX_TIMEOUT_MS,
    );

    if (code !== 0 || !fs.existsSync(outPath)) {
      // The tool reports failures as a JSON error envelope on stdout; fall back
      // to raw stderr only when that is absent.
      let detail = stderr.trim() || stdout.trim();
      try {
        const parsed = JSON.parse(stdout.trim()) as { message?: string };
        if (parsed.message) detail = parsed.message;
      } catch {
        /* not JSON — keep the raw text */
      }
      throw new VocalSynthError(`Voice render failed: ${detail}`, 'VOX_FAILED');
    }

    let unvoicedIndices: number[] = [];
    try {
      const parsed = JSON.parse(stdout.trim()) as { unvoiced_indices?: number[] };
      if (Array.isArray(parsed.unvoiced_indices)) unvoicedIndices = parsed.unvoiced_indices;
    } catch {
      /* the WAV exists; a missing report is not fatal */
    }

    return { filePath: outPath, durationSec: request.durationSec, unvoicedIndices };
  } finally {
    // The syllable fragments are scratch; only the output lives in outputDir.
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
