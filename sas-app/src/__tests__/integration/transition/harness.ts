/**
 * Transition Generator — Shared Integration Test Harness
 *
 * Provides seeded DB state, fixture WAVs, and a fake audio engine for the
 * transition-generator integration tests. Per the project test-discipline rule,
 * these tests use a real on-disk SQLite database (not mocks) with the real
 * frozen v1 schema (applyV1Schema). Only the C++ audio engine and the LLM are stubbed.
 *
 * The seeded project matches the "Latin jazz" example from the transition
 * generator proposal at docs-ai-planning/signals_and_sorcery_transition_generator_proposal.md:
 *   Scene A: C# minor, 120 BPM, 4 bars, 3 layers (bassline, kick, organ)
 *   Scene B: C# minor, 120 BPM, 4 bars, 3 layers (bassline, kick, plucks)
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { applyV1Schema } from '../../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

export interface SeededLayer {
  trackId: string;
  engineTrackId: string;
  role: 'bass' | 'drums' | 'pad' | 'lead' | 'percussion' | 'chords';
  displayName: string;
  /** Absolute path to a fixture WAV that represents this layer (bounced 4-bar stem). */
  assetPath: string;
}

export interface SeededScene {
  sceneId: string;
  /** Scene display name — "Scene A" / "Scene B". */
  name: string;
  key: string;        // "C#:min"
  bpm: number;
  bars: number;       // 4
  /** 4 bars × 4 quarter-bar slots, canonical "Root:type" strings. */
  chords: Record<'1' | '2' | '3' | '4', [string, string, string, string]>;
  layers: SeededLayer[];
}

export interface TransitionHarness {
  db: Database.Database;
  dbPath: string;
  tmpDir: string;
  projectId: string;
  sceneA: SeededScene;
  sceneB: SeededScene;
  /** Call this in afterEach / afterAll. Safe to call multiple times. */
  destroy: () => void;
}

/** Latin jazz example chord grid from the proposal — Scene A. */
const SCENE_A_CHORDS: SeededScene['chords'] = {
  '1': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
  '2': ['F#:min', 'F#:min', 'F#:min', 'F#:min'],
  '3': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
  '4': ['G#:min', 'G#:min', 'G#:min', 'G#:min'],
};

/** Latin jazz example chord grid from the proposal — Scene B. */
const SCENE_B_CHORDS: SeededScene['chords'] = {
  '1': ['A:maj7', 'A:maj7', 'A:maj7', 'A:maj7'],
  '2': ['F#:min', 'F#:min', 'F#:min', 'F#:min'],
  '3': ['D#:dim', 'D#:dim', 'G#:7', 'G#:7'],
  '4': ['C#:min', 'C#:min', 'G#:7', 'G#:7'],
};

const SCENE_A_LAYERS: Array<Omit<SeededLayer, 'trackId' | 'engineTrackId' | 'assetPath'>> = [
  { role: 'bass', displayName: 'Upright Bass' },
  { role: 'drums', displayName: 'Kit' },
  { role: 'pad', displayName: 'Organ' },
];

const SCENE_B_LAYERS: Array<Omit<SeededLayer, 'trackId' | 'engineTrackId' | 'assetPath'>> = [
  { role: 'bass', displayName: 'Sub Bass' },
  { role: 'drums', displayName: 'Kit' },
  { role: 'lead', displayName: 'Plucks' },
];

/**
 * Create the shared harness: temp DB, v1 schema applied, project + two scenes seeded,
 * fixture WAVs written to tmp.
 */
export async function createHarness(opts: { testName?: string } = {}): Promise<TransitionHarness> {
  const runId = uuidv4().slice(0, 8);
  const tag = opts.testName ? opts.testName.replace(/[^a-zA-Z0-9]/g, '-') : 'transition';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sas-transition-harness-${tag}-`));
  const dbPath = path.join(tmpDir, `${tag}-${runId}.db`);

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  applyV1Schema(db);

  // Seed project
  const projectId = uuidv4();
  db.prepare(
    `INSERT INTO projects (id, engine_project_id, project_path, name, tempo, binding_status)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(projectId, `{TEST-${runId}}`, path.join(tmpDir, 'test.rpp'), `Transition Test ${runId}`, 120, 'bound');

  // Seed scenes
  const sceneA = await seedScene(db, {
    projectId,
    tmpDir,
    name: 'Scene A',
    position: 0,
    chords: SCENE_A_CHORDS,
    layerSpecs: SCENE_A_LAYERS,
    layerIdPrefix: 'a',
  });

  const sceneB = await seedScene(db, {
    projectId,
    tmpDir,
    name: 'Scene B',
    position: 1,
    chords: SCENE_B_CHORDS,
    layerSpecs: SCENE_B_LAYERS,
    layerIdPrefix: 'b',
  });

  return {
    db,
    dbPath,
    tmpDir,
    projectId,
    sceneA,
    sceneB,
    destroy: () => {
      try { db.close(); } catch { /* already closed */ }
      try {
        if (fs.existsSync(tmpDir)) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } catch { /* best-effort */ }
    },
  };
}

interface SeedSceneOpts {
  projectId: string;
  tmpDir: string;
  name: string;
  position: number;
  chords: SeededScene['chords'];
  layerSpecs: Array<Omit<SeededLayer, 'trackId' | 'engineTrackId' | 'assetPath'>>;
  layerIdPrefix: 'a' | 'b';
}

async function seedScene(db: Database.Database, opts: SeedSceneOpts): Promise<SeededScene> {
  const sceneId = uuidv4();
  const chordProgressionId = uuidv4();

  // Chord progression row: convert 4-bar × 4-slot grid to a flat array of {root, quality, position}
  const flatChords: Array<{ root: string; quality: string; position: number }> = [];
  let pos = 0;
  for (const bar of ['1', '2', '3', '4'] as const) {
    for (const chordStr of opts.chords[bar]) {
      const [root, quality] = chordStr.split(':');
      flatChords.push({ root, quality, position: pos++ });
    }
  }

  db.prepare(
    `INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    chordProgressionId,
    opts.projectId,
    'C#',
    'minor',
    JSON.stringify(flatChords),
    1,         // bars_per_chord — field is INTEGER; we store per-slot chords and let callers interpret the 16-entry grid
    0,         // not locked
    12345      // deterministic seed for repeatability
  );

  db.prepare(
    `INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, chord_progression_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(sceneId, opts.projectId, opts.name, opts.position, 0, 4, '#9333EA', chordProgressionId);

  // Seed layers with fixture WAVs.
  const layers: SeededLayer[] = [];
  for (let i = 0; i < opts.layerSpecs.length; i++) {
    const spec = opts.layerSpecs[i];
    const layerId = `${opts.layerIdPrefix}_layer_${String(i + 1).padStart(2, '0')}`;
    const trackId = uuidv4();
    const engineTrackId = `{${opts.layerIdPrefix.toUpperCase()}-TRACK-${i + 1}-${uuidv4().slice(0, 6)}}`;

    const assetPath = path.join(opts.tmpDir, `${layerId}.wav`);
    writeFixtureWav(assetPath, {
      bpm: 120,
      bars: 4,
      frequencyHz: 220 + i * 55,  // distinct pitch per layer so tests can differentiate
      role: spec.role,
    });

    db.prepare(
      `INSERT INTO tracks (
        id, project_id, scene_id, display_name, engine_track_id, track_index,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
    ).run(trackId, opts.projectId, sceneId, spec.displayName, engineTrackId, i);

    layers.push({
      trackId,
      engineTrackId,
      role: spec.role,
      displayName: spec.displayName,
      assetPath,
    });
  }

  return {
    sceneId,
    name: opts.name,
    key: 'C#:min',
    bpm: 120,
    bars: 4,
    chords: opts.chords,
    layers,
  };
}

/**
 * Write a deterministic PCM WAV file — a 4-bar 120-BPM sine at a given frequency,
 * with a role-specific amplitude envelope so tests can visually/audibly distinguish
 * drum-like bursts from sustained harmonic tones.
 *
 * Format: 44100 Hz, 16-bit, stereo.
 */
export function writeFixtureWav(
  outputPath: string,
  opts: {
    bpm: number;
    bars: number;
    frequencyHz: number;
    role: SeededLayer['role'];
    sampleRate?: number;
    meter?: number;
  }
): void {
  const sampleRate = opts.sampleRate ?? 44100;
  const meter = opts.meter ?? 4;
  const secondsPerBeat = 60 / opts.bpm;
  const totalBeats = opts.bars * meter;
  const totalSeconds = totalBeats * secondsPerBeat;
  const numFrames = Math.round(totalSeconds * sampleRate);
  const channels = 2;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;

  // Compute envelope per sample depending on role: drums/percussion get short decaying
  // bursts aligned to beats; sustained roles get a steady tone with a slow swell.
  const samplesPerBeat = sampleRate * secondsPerBeat;
  const twoPiF = 2 * Math.PI * opts.frequencyHz;

  const dataBytes = numFrames * channels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataBytes);

  // RIFF header
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);                              // fmt chunk size
  buffer.writeUInt16LE(1, 20);                               // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byte rate
  buffer.writeUInt16LE(channels * bytesPerSample, 32);       // block align
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numFrames; i++) {
    const t = i / sampleRate;
    let envelope: number;
    if (opts.role === 'drums' || opts.role === 'percussion') {
      // Decaying burst at each beat boundary (every samplesPerBeat samples).
      const beatPosition = (i % samplesPerBeat) / samplesPerBeat;
      envelope = Math.exp(-beatPosition * 10);
    } else {
      // Sustained sine with a slow bar-level swell.
      const barPosition = (i % (samplesPerBeat * meter)) / (samplesPerBeat * meter);
      envelope = 0.5 + 0.3 * Math.sin(barPosition * 2 * Math.PI);
    }
    const amp = envelope * 0.25;   // -12 dBFS peak
    const s = Math.round(amp * Math.sin(twoPiF * t) * 32767);
    const idx = 44 + i * channels * bytesPerSample;
    buffer.writeInt16LE(s, idx);       // L
    buffer.writeInt16LE(s, idx + 2);   // R
  }

  fs.writeFileSync(outputPath, buffer);
}

/**
 * Minimal in-memory fake of the EngineClient JSON-RPC client. Implements only the
 * methods the transition generator reaches for. Each method is an async stub that
 * produces deterministic artifacts (for sceneRenderOnly, a fresh WAV whose content is
 * keyed on the trackIds filter so tests can assert per-layer isolation).
 *
 * Tests that need custom behavior for a method can just monkey-patch it on the instance.
 */
export interface FakeRenderOptions {
  loopBars?: number;
  bpm?: number;
  sampleRate?: number;
  bitDepth?: number;
  usePlugins?: boolean;
  restorePluginState?: boolean;
  initDelayMs?: number;
  pumpMessageLoop?: boolean;
  messageLoopMs?: number;
  trackIds?: string[];
  neutralizePan?: boolean;
  normaliseToLevelDb?: number;
  /** Scene meter as integers (multi-time-signature); omitted = engine default 4/4. */
  timeSigNumerator?: number;
  timeSigDenominator?: number;
}

export class FakeAudioEngine {
  public readonly renderCalls: Array<{
    sceneId: string;
    trackIds: string[] | undefined;
    outputPath: string;
    /** Full options bag passed to sceneRenderOnly — used by regression tests
     *  that assert specific flags (e.g. restorePluginState) are present. */
    options: FakeRenderOptions;
  }> = [];
  public readonly performanceDeckLoadCalls: Array<{ filePath: string; tag?: string }> = [];
  public readonly muteCalls: Array<{ engineTrackId: string; muted: boolean }> = [];

  constructor(private readonly tmpDir: string) {}

  async sceneRenderOnly(
    sceneId: string,
    options: FakeRenderOptions = {}
  ): Promise<{ success: true; outputPath: string; durationSeconds: number }> {
    const idsLabel = (options.trackIds && options.trackIds.length > 0)
      ? options.trackIds.slice().sort().join('_').replace(/[^a-zA-Z0-9_-]/g, '')
      : 'all';
    const outputPath = path.join(
      this.tmpDir,
      `fake-render-${sceneId.slice(0, 8)}-${idsLabel.slice(0, 32)}-${Date.now()}.wav`
    );

    // Write a deterministic marker WAV whose frequency is a hash of the trackIds,
    // so tests can assert that different filters produce different audio.
    // Use Math.imul for true 32-bit arithmetic and a 10000-bucket spread so
    // distinct seeds essentially never collide onto the same frequency.
    const seedStr = `${sceneId}|${options.trackIds?.join(',') ?? 'all'}`;
    let h = 0;
    for (const ch of seedStr) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
    const freq = 110 + ((h >>> 0) % 10000) * 0.05;
    writeFixtureWav(outputPath, {
      bpm: options.bpm ?? 120,
      bars: options.loopBars ?? 4,
      frequencyHz: freq,
      role: 'pad',
      sampleRate: options.sampleRate ?? 44100,
    });

    this.renderCalls.push({ sceneId, trackIds: options.trackIds, outputPath, options });
    return {
      success: true,
      outputPath,
      durationSeconds: (options.loopBars ?? 4) * 4 * (60 / (options.bpm ?? 120)),
    };
  }

  async performanceDeckLoadFile(filePath: string, tag?: string): Promise<{ success: true }> {
    this.performanceDeckLoadCalls.push({ filePath, tag });
    return { success: true };
  }

  async setTrackMute(engineTrackId: string, muted: boolean): Promise<{ success: true }> {
    this.muteCalls.push({ engineTrackId, muted });
    return { success: true };
  }

  /** Reset recorded call logs between tests without rebuilding the instance. */
  resetCallLog(): void {
    this.renderCalls.length = 0;
    this.performanceDeckLoadCalls.length = 0;
    this.muteCalls.length = 0;
  }
}

/**
 * LLM stub installer. Replaces `LLMService.getInstance().generate` for the duration
 * of a test. Responses are matched by the `stage` tag that the transition generator
 * passes via the system prompt prefix (see transition-generator.ts prompt templates).
 *
 * Multi-attempt testing: pass an array of strings per stage — call N returns index
 * min(N, array.length - 1). This lets integration tests exercise the retry/feedback
 * loop by making the first response invalid and the second valid.
 */
export type LLMStubResponses = Partial<Record<'chord-bridge' | 'event-placement', string | string[]>>;

export interface LLMStubHandle {
  restore(): void;
  callLog: Array<{ stage: string; system: string; user: string; attempt: number }>;
}

export async function installLLMStub(responses: LLMStubResponses): Promise<LLMStubHandle> {
  const { LLMService } = await import('../../../main/services/llm-service');
  const instance = LLMService.getInstance();
  const original = instance.generate.bind(instance);
  const perStageCounts: Record<string, number> = {};
  const callLog: LLMStubHandle['callLog'] = [];

  instance.generate = async (prompt: { system: string; user: string }): Promise<string> => {
    const stage = detectStage(prompt.system) ?? 'event-placement';
    const attempt = (perStageCounts[stage] ?? 0);
    perStageCounts[stage] = attempt + 1;
    callLog.push({ stage, system: prompt.system, user: prompt.user, attempt });

    const cfg = responses[stage as 'chord-bridge' | 'event-placement'];
    if (cfg === undefined) {
      throw new Error(`LLM stub: no canned response for stage "${stage}"`);
    }
    if (Array.isArray(cfg)) {
      return cfg[Math.min(attempt, cfg.length - 1)];
    }
    return cfg;
  };

  return {
    restore: () => { instance.generate = original; },
    callLog,
  };
}

function detectStage(systemPrompt: string): 'chord-bridge' | 'event-placement' | null {
  // The transition generator tags its prompts with an identifying marker so tests can
  // dispatch canned responses. If the generator ever changes its tags, update this.
  if (/TRANSITION_STAGE:\s*chord-bridge/.test(systemPrompt)) return 'chord-bridge';
  if (/TRANSITION_STAGE:\s*event-placement/.test(systemPrompt)) return 'event-placement';
  return null;
}
