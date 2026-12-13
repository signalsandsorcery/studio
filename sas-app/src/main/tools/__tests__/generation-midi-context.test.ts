/**
 * Path B generation context — the de-blinding of dsl_generate_midi /
 * add_instrument.
 *
 * Pins:
 *   - buildGenerationContextForTrack assembles chords + sibling notes from
 *     the DB (real in-memory sqlite) in Path B's note shape (start_qn/…)
 *   - reference pins flow through (pinned first + flagged)
 *   - formatGenerationContext renders pinned tracks as a REFERENCE block
 *     with FULL note JSON + the counterpoint instruction, ambient tracks as
 *     the pitch summary, and track names on headers
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

// ── Mock preamble mirrors generation-midi-tools.test.ts ─────────────────
const mockEngine = {
  getTrackList: jest.fn<AnyMock>(),
  clearMidiClips: jest.fn<AnyMock>(),
  createMidiClip: jest.fn<AnyMock>(),
  transportGetBPM: jest.fn<AnyMock>(),
  projectSave: jest.fn<AnyMock>(),
  loadPlugin: jest.fn<AnyMock>(),
  getPluginList: jest.fn<AnyMock>(),
  setPluginState: jest.fn<AnyMock>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<AnyMock>().mockResolvedValue(mockEngine),
}));
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn<AnyMock>().mockResolvedValue({ found: true, pluginIndex: 0 }),
}));
jest.mock('../../services/llm-service', () => ({
  getLLMService: jest.fn<AnyMock>().mockReturnValue({
    isAvailable: jest.fn<AnyMock>().mockReturnValue(true),
    generate: jest.fn<AnyMock>(),
    generateMIDI: jest.fn<AnyMock>(),
  }),
}));
jest.mock('../../tracking/midi-generation-tracker', () => ({
  midiGenerationTracker: {
    startGeneration: jest.fn<AnyMock>(),
    setLLMAvailable: jest.fn<AnyMock>(),
    trackGenerationContext: jest.fn<AnyMock>(),
    trackLLMRequest: jest.fn<AnyMock>(),
    trackLLMResponse: jest.fn<AnyMock>(),
    trackValidation: jest.fn<AnyMock>(),
    trackInsertion: jest.fn<AnyMock>(),
    completeGeneration: jest.fn<AnyMock>().mockReturnValue(null),
  },
}));
const mockGetCurrentProject = jest.fn<AnyMock>();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));
jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  enginePresetService: {
    getCategories: jest.fn<AnyMock>().mockResolvedValue([]),
    getRandomPreset: jest.fn<AnyMock>(),
  },
}));
jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn<AnyMock>().mockReturnValue('Basses-low'),
}));
jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    processClipSpec: jest.fn<AnyMock>((spec: unknown) => spec),
    clampToRegister: jest.fn<AnyMock>((spec: unknown) => spec),
  },
}));

// Real in-memory sqlite behind the database module (house rule: seed data
// over DB-layer mocks). `mock`-prefixed so the hoisted factory may close over it.
import Database from 'better-sqlite3';
const mockDbRef: { db: InstanceType<typeof Database> | null } = { db: null };

import { buildGenerationContextForTrack } from '../generation-midi-tools';
import {
  buildMidiContextSection,
  type MidiPromptConcurrentTrack,
} from '../../services/midi-prompt-context';

function seedDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, tempo REAL, time_signature_num INTEGER,
      time_signature_den INTEGER, active_scene_id TEXT
    );
    CREATE TABLE loop_sections (
      id TEXT PRIMARY KEY, length_bars INTEGER, chord_progression_id TEXT,
      genre TEXT, contract_prompt TEXT,
      time_signature TEXT NOT NULL DEFAULT '4/4'
    );
    CREATE TABLE chord_progressions (
      id TEXT PRIMARY KEY, key_tonic TEXT, key_mode TEXT,
      bars_per_chord INTEGER, chords TEXT
    );
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY, project_id TEXT, scene_id TEXT, engine_track_id TEXT,
      display_name TEXT, role TEXT, prompt TEXT, plugin_id TEXT,
      midi_data TEXT, track_index INTEGER, created_at INTEGER
    );
  `);
  const chords: Array<{ root: string; quality: string; position: number }> = [];
  for (let b = 0; b < 8; b++) chords.push({ root: 'A', quality: 'min', position: b });
  db.prepare(`INSERT INTO projects VALUES ('p1', 170, 4, 4, 'scene-1')`).run();
  db.prepare(`INSERT INTO chord_progressions VALUES ('cp-1', 'A', 'minor', 1, ?)`)
    .run(JSON.stringify(chords));
  db.prepare(
    `INSERT INTO loop_sections (id, length_bars, chord_progression_id, genre, contract_prompt)
     VALUES ('scene-1', 2, 'cp-1', 'dnb', NULL)`
  ).run();

  const midi = (pitch: number): string =>
    JSON.stringify([{ startTime: 0, duration: 1, pitch, velocity: 100 }]);
  const insert = db.prepare(
    `INSERT INTO tracks VALUES (?, 'p1', 'scene-1', ?, ?, ?, ?, NULL, ?, ?, ?)`
  );
  insert.run('db-target', 'eng-target', 'Target', 'lead', null, midi(70), 1, 1);
  insert.run('db-bass', 'eng-bass', 'Deep Bass', 'bass', 'rolling sub', midi(36), 2, 2);
  insert.run('db-cello', 'eng-cello', 'Cello II', 'strings', 'legato line', midi(50), 3, 3);
  return db;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDbRef.db = seedDb();
  mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', activeSceneId: 'scene-1' });
});

describe('buildGenerationContextForTrack', () => {
  // Off a core project the track's scene and siblings were the retired music DB's (D-672), whose read threw into "continue
  // without": no context, even for a seeded track. On a core project dsl_generate_midi is core-routed and builds the
  // context from the document (core-generation.s639).
  it('off a core project answers no context, even for a track with a scene and siblings', async () => {
    expect(await buildGenerationContextForTrack('eng-target')).toBeUndefined();
    expect(await buildGenerationContextForTrack('eng-target', { pinTrackDbIds: ['x'] })).toBeUndefined();
  });

  it('returns undefined without a bound project or a DB row for the track', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    expect(await buildGenerationContextForTrack('eng-target')).toBeUndefined();

    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', activeSceneId: 'scene-1' });
    expect(await buildGenerationContextForTrack('eng-not-in-db')).toBeUndefined();
  });
});

describe('buildMidiContextSection — REFERENCE rendering (the LIVE Path B prompt)', () => {
  function trackWith(pinned: boolean): MidiPromptConcurrentTrack {
    return {
      trackId: 'eng-cello',
      role: 'strings',
      noteCount: 1,
      name: 'Cello II',
      ...(pinned ? { pinned: true } : {}),
      notesByChord: [
        {
          chord: 'Am',
          startQn: 0,
          endQn: 4,
          notes: [{ start_qn: 0.5, dur_qn: 1.5, pitch: 50, vel: 88, chan: 0 }],
        },
      ],
    };
  }

  it('renders pinned tracks under the REFERENCE header with full note JSON + rule 5', () => {
    const text = buildMidiContextSection({ concurrentTracks: [trackWith(true)] });
    expect(text).toContain('=== REFERENCE TRACKS (write in counterpoint against these) ===');
    expect(text).toContain('STRINGS Track "Cello II"');
    expect(text).toContain('"start_qn":0.5');
    expect(text).toContain('"dur_qn":1.5');
    expect(text).toContain('5. Treat the REFERENCE TRACKS');
    expect(text).not.toContain('=== CONCURRENT TRACKS ===');
  });

  it('renders unpinned tracks as the ambient pitch summary without rule 5', () => {
    const text = buildMidiContextSection({ concurrentTracks: [trackWith(false)] });
    expect(text).toContain('=== CONCURRENT TRACKS ===');
    expect(text).toContain('STRINGS Track "Cello II"');
    expect(text).toContain('playing D3 (1 notes)');
    expect(text).not.toContain('REFERENCE TRACKS');
    expect(text).not.toContain('5. Treat the REFERENCE TRACKS');
  });

  it('splits mixed pinned/ambient into both sections, REFERENCE first', () => {
    const pinnedTrack = trackWith(true);
    const ambientTrack = { ...trackWith(false), name: 'Pad', role: 'pads' };
    const text = buildMidiContextSection({
      concurrentTracks: [ambientTrack, pinnedTrack],
      chordProgression: { chordsPerBeat: ['Am', 'Am', 'Am', 'Am'], key: 'A minor' },
    });
    expect(text).toContain('=== CHORD PROGRESSION ===');
    const refIdx = text.indexOf('=== REFERENCE TRACKS');
    const ambIdx = text.indexOf('=== CONCURRENT TRACKS ===');
    expect(refIdx).toBeGreaterThan(-1);
    expect(ambIdx).toBeGreaterThan(refIdx);
    expect(text).toContain('PADS Track "Pad"');
  });

  it('returns the empty string with no chords and no tracks', () => {
    expect(buildMidiContextSection({})).toBe('');
  });

  it('renders the groove digest between CONCURRENT TRACKS and IMPORTANT', () => {
    const digest = "BAND GROOVE (derived from the scene's current tracks):\n- Shared accents (tracks hit within the same 16th): beat 1 every bar.";
    const text = buildMidiContextSection({
      concurrentTracks: [trackWith(false)],
      grooveDigest: digest,
    });
    expect(text).toContain(`=== BAND GROOVE ===\n${digest}`);
    const ambIdx = text.indexOf('=== CONCURRENT TRACKS ===');
    const grooveIdx = text.indexOf('=== BAND GROOVE ===');
    const importantIdx = text.indexOf('=== IMPORTANT ===');
    expect(grooveIdx).toBeGreaterThan(ambIdx);
    expect(importantIdx).toBeGreaterThan(grooveIdx);
  });
});
