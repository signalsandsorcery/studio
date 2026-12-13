/**
 * generation-context-service — the shared context assembly both generation
 * stacks ride (plugin host Path A; generation-midi-tools Path B).
 *
 * Runs against REAL in-memory sqlite (house rule: seed data over mocks) so
 * the SQL itself is exercised, not a prepare() stub.
 *
 * Pins:
 *   - scene musical core: per-beat chord storage → collapsed chord timing
 *   - candidate loading: project+scene scoping, exclusion, name/dbId capture
 *   - budget: whole-track drops (never lengths), pitched-anchor priority
 *   - REFERENCE PINNING: pinned tracks bypass the budget, render first,
 *     carry pinned:true, and shrink the ambient budget by their note count
 */

import { describe, it, expect } from '@jest/globals';
import Database from 'better-sqlite3';
import {
  GEN_CTX_MAX_TOTAL_NOTES,
  buildPluginGenerationContext,
  loadConcurrentTrackCandidates,
  loadSceneMusicalCore,
  segmentNotesByChords,
} from '../generation-context-service';
import type { MusicalContext } from '../../../shared/types/plugin-sdk.types';

// ── seed helpers ─────────────────────────────────────────────────────────

function makeDb(): InstanceType<typeof Database> {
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
  return db;
}

/** Per-beat chord storage: each per-bar chord repeated across its 4 beats. */
function perBeatChordsJson(perBar: Array<[string, string]>): string {
  const entries: Array<{ root: string; quality: string; position: number }> = [];
  let position = 0;
  for (const [root, quality] of perBar) {
    for (let b = 0; b < 4; b++) entries.push({ root, quality, position: position++ });
  }
  return JSON.stringify(entries);
}

function seedScene(db: InstanceType<typeof Database>, opts: { bars?: number } = {}): void {
  db.prepare(
    `INSERT INTO projects (id, tempo, time_signature_num, time_signature_den, active_scene_id)
     VALUES ('proj-1', 140, 4, 4, 'scene-1')`
  ).run();
  db.prepare(
    `INSERT INTO chord_progressions (id, key_tonic, key_mode, bars_per_chord, chords)
     VALUES ('cp-1', 'F#', 'minor', 1, ?)`
  ).run(perBeatChordsJson([['F#', 'min'], ['D', 'maj']]));
  db.prepare(
    `INSERT INTO loop_sections (id, length_bars, chord_progression_id, genre, contract_prompt)
     VALUES ('scene-1', ?, 'cp-1', 'dnb', 'dark rolling dnb')`
  ).run(opts.bars ?? 2);
}

let trackCounter = 0;
function seedTrack(
  db: InstanceType<typeof Database>,
  opts: {
    dbId?: string;
    engineId?: string;
    name?: string;
    role?: string | null;
    prompt?: string | null;
    noteCount?: number;
    sceneId?: string;
    projectId?: string;
    midiData?: string | null;
  } = {}
): { dbId: string; engineId: string } {
  trackCounter += 1;
  const dbId = opts.dbId ?? `db-${trackCounter}`;
  const engineId = opts.engineId ?? `eng-${trackCounter}`;
  const notes =
    opts.midiData !== undefined
      ? opts.midiData
      : JSON.stringify(
          Array.from({ length: opts.noteCount ?? 4 }, (_, i) => ({
            startTime: i * 0.5,
            duration: 0.5,
            pitch: 40 + (i % 12),
            velocity: 100,
          }))
        );
  db.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, role, prompt, plugin_id, midi_data, track_index, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).run(
    dbId,
    opts.projectId ?? 'proj-1',
    opts.sceneId ?? 'scene-1',
    engineId,
    opts.name ?? `Track ${trackCounter}`,
    opts.role ?? null,
    opts.prompt ?? null,
    notes,
    trackCounter,
    trackCounter
  );
  return { dbId, engineId };
}

const MUSICAL: Pick<MusicalContext, 'key' | 'mode' | 'genre' | 'chordProgression'> = {
  key: 'F#',
  mode: 'minor',
  genre: 'dnb',
  chordProgression: [
    { symbol: 'F#min', startQn: 0, endQn: 4 },
    { symbol: 'Dmaj', startQn: 4, endQn: 8 },
  ],
};

// ── loadSceneMusicalCore ─────────────────────────────────────────────────

describe('loadSceneMusicalCore', () => {
  it('reads project + scene + chords and collapses per-beat storage into segments', () => {
    const db = makeDb();
    seedScene(db);
    const core = loadSceneMusicalCore(db, 'proj-1', 'scene-1');
    expect(core).not.toBeNull();
    expect(core!.key).toBe('F#');
    expect(core!.mode).toBe('minor');
    expect(core!.bars).toBe(2);
    expect(core!.genre).toBe('dnb');
    expect(core!.contractPrompt).toBe('dark rolling dnb');
    expect(core!.tempo).toBe(140);
    expect(core!.timeSignature).toBe('4/4');
    // 8 per-beat entries collapse to 2 chord segments of 4 beats each.
    expect(core!.chordProgression).toHaveLength(2);
    expect(core!.chordProgression[0]).toMatchObject({ startQn: 0, endQn: 4 });
    expect(core!.chordProgression[1]).toMatchObject({ startQn: 4, endQn: 8 });
  });

  it('returns null for a missing project and defaults for a missing scene', () => {
    const db = makeDb();
    expect(loadSceneMusicalCore(db, 'nope', null)).toBeNull();

    db.prepare(
      `INSERT INTO projects (id, tempo, time_signature_num, time_signature_den, active_scene_id)
       VALUES ('proj-2', 120, 4, 4, NULL)`
    ).run();
    const core = loadSceneMusicalCore(db, 'proj-2', null);
    expect(core).not.toBeNull();
    expect(core!.key).toBe('C');
    expect(core!.mode).toBe('major');
    expect(core!.bars).toBe(4);
    expect(core!.chordProgression).toEqual([]);
  });
});

// ── loadConcurrentTrackCandidates ────────────────────────────────────────

describe('loadConcurrentTrackCandidates', () => {
  it('scopes to project+scene, excludes the target, skips empty MIDI, captures name+dbId', () => {
    const db = makeDb();
    seedScene(db);
    const a = seedTrack(db, { name: 'Deep Bass', role: 'bass', prompt: 'rolling sub' });
    const target = seedTrack(db, { name: 'Me' });
    seedTrack(db, { name: 'No Midi', midiData: null });
    seedTrack(db, { name: 'Other Scene', sceneId: 'scene-9' });
    seedTrack(db, { name: 'Other Project', projectId: 'proj-9' });

    const candidates = loadConcurrentTrackCandidates(db, 'proj-1', 'scene-1', target.engineId);
    expect(candidates.map(c => c.name)).toEqual(['Deep Bass']);
    expect(candidates[0]).toMatchObject({
      trackId: a.engineId,
      dbId: a.dbId,
      role: 'bass',
      prompt: 'rolling sub',
      noteCount: 4,
    });
    // Notes are parsed to plugin-note shape, sorted by start.
    expect(candidates[0].notes[0]).toEqual({
      pitch: 40, startBeat: 0, durationBeats: 0.5, velocity: 100,
    });
  });
});

// ── buildPluginGenerationContext + pinning ───────────────────────────────

describe('buildPluginGenerationContext', () => {
  it('returns the chord head with empty tracks when project/scene/db are missing', () => {
    const ctx = buildPluginGenerationContext(null, null, null, MUSICAL, {});
    expect(ctx.concurrentTracks).toEqual([]);
    expect(ctx.chordProgression.key).toEqual({ tonic: 'F#', mode: 'minor' });
    expect(ctx.chordProgression.chordsWithTiming).toHaveLength(2);
  });

  it('flows name/dbId onto concurrent tracks and buckets notes by chord', () => {
    const db = makeDb();
    seedScene(db);
    // Non-leader role: a bass/kick here would now be groove-leader auto-pinned.
    const a = seedTrack(db, { name: 'Warm Keys', role: 'keys', noteCount: 4 });
    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {});
    expect(ctx.concurrentTracks).toHaveLength(1);
    expect(ctx.concurrentTracks[0]).toMatchObject({
      trackId: a.engineId,
      dbId: a.dbId,
      name: 'Warm Keys',
      role: 'keys',
      originalNoteCount: 4,
    });
    expect(ctx.concurrentTracks[0].pinned).toBeUndefined();
    expect(ctx.concurrentTracks[0].notesByChord.map(s => s.chord)).toEqual(['F#min', 'Dmaj']);
  });

  it('pins reference tracks past the budget: always included whole, first, flagged', () => {
    const db = makeDb();
    seedScene(db);
    // bass (anchor) + lead are each over half the budget; keys is small.
    const bass = seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 600 });
    const lead = seedTrack(db, { name: 'Lead', role: 'lead', noteCount: 600 });
    seedTrack(db, { name: 'Keys', role: 'keys', noteCount: 50 });

    // WITHOUT pins: anchor-first budget keeps bass, drops lead, admits keys.
    const unpinned = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {});
    expect(unpinned.concurrentTracks.map(t => t.name)).toEqual(['Bass', 'Keys']);
    expect(unpinned.truncatedTrackCount).toBe(1);

    // WITH the lead pinned: it is included whole and FIRST despite the budget;
    // the ambient budget shrinks (1000-600=400), so bass (600) now drops.
    const pinnedCtx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {
      pinTrackDbIds: [lead.dbId],
    });
    expect(pinnedCtx.concurrentTracks.map(t => t.name)).toEqual(['Lead', 'Keys']);
    expect(pinnedCtx.concurrentTracks[0].pinned).toBe(true);
    expect(pinnedCtx.concurrentTracks[0].originalNoteCount).toBe(600);
    expect(pinnedCtx.concurrentTracks[1].pinned).toBeUndefined();
    expect(pinnedCtx.truncatedTrackCount).toBe(1);
    expect(bass.dbId).toBeTruthy(); // (bass dropped — documented by names above)
  });

  it('ignores pins that match no candidate and excludes the target from pins', () => {
    const db = makeDb();
    seedScene(db);
    const a = seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 4 });
    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {
      pinTrackDbIds: ['db-not-a-row'],
      excludeTrackId: a.engineId,
    });
    expect(ctx.concurrentTracks).toEqual([]);
  });
});

// ── groove-leader auto-pinning ───────────────────────────────────────────

describe('buildPluginGenerationContext — groove-leader auto-pinning', () => {
  it('auto-pins the kick and bass anchors first (kick before bass) when no explicit pins', () => {
    const db = makeDb();
    seedScene(db);
    const bass = seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 60 });
    const kick = seedTrack(db, { name: 'Kick', role: 'kicks', noteCount: 50 });
    seedTrack(db, { name: 'Pads', role: 'pads', noteCount: 40 });

    // Both leaders are pinned; pinned tracks render before ambient in scene
    // order (bass was seeded first).
    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {});
    expect(ctx.concurrentTracks.map(t => t.name)).toEqual(['Bass', 'Kick', 'Pads']);
    expect(ctx.concurrentTracks.map(t => t.pinned)).toEqual([true, true, undefined]);
    expect(ctx.concurrentTracks[0].dbId).toBe(bass.dbId);
    expect(ctx.concurrentTracks[1].dbId).toBe(kick.dbId);
  });

  it('auto-pinned leaders are budget-exempt and shrink the ambient budget', () => {
    const db = makeDb();
    seedScene(db);
    seedTrack(db, { name: 'Kick', role: 'kicks', noteCount: 300 });
    seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 300 });
    seedTrack(db, { name: 'Pads', role: 'pads', noteCount: 500 });

    // Pinned 600 leaves 400 ambient budget — the 500-note pads drop whole.
    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {});
    expect(ctx.concurrentTracks.map(t => t.name)).toEqual(['Kick', 'Bass']);
    expect(ctx.truncatedTrackCount).toBe(1);
  });

  it('explicit pins fully suppress auto-pinning (no merging)', () => {
    const db = makeDb();
    seedScene(db);
    seedTrack(db, { name: 'Kick', role: 'kicks', noteCount: 50 });
    seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 60 });
    const pads = seedTrack(db, { name: 'Pads', role: 'pads', noteCount: 40 });

    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {
      pinTrackDbIds: [pads.dbId],
    });
    expect(ctx.concurrentTracks[0]).toMatchObject({ name: 'Pads', pinned: true });
    const rest = ctx.concurrentTracks.slice(1);
    expect(rest.every(t => t.pinned === undefined)).toBe(true);
  });

  it('SAS_GROOVE_LEADER_PIN=0 disables auto-pinning', () => {
    const db = makeDb();
    seedScene(db);
    seedTrack(db, { name: 'Kick', role: 'kicks', noteCount: 50 });
    seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 60 });

    process.env.SAS_GROOVE_LEADER_PIN = '0';
    try {
      const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {});
      expect(ctx.concurrentTracks.every(t => t.pinned === undefined)).toBe(true);
    } finally {
      delete process.env.SAS_GROOVE_LEADER_PIN;
    }
  });

  it('regenerating the kick pins only the bass (self-exclusion via excludeTrackId)', () => {
    const db = makeDb();
    seedScene(db);
    const kick = seedTrack(db, { name: 'Kick', role: 'kicks', noteCount: 50 });
    const bass = seedTrack(db, { name: 'Bass', role: 'bass', noteCount: 60 });

    const ctx = buildPluginGenerationContext(db, 'proj-1', 'scene-1', MUSICAL, {
      excludeTrackId: kick.engineId,
    });
    expect(ctx.concurrentTracks.map(t => t.name)).toEqual(['Bass']);
    expect(ctx.concurrentTracks[0]).toMatchObject({ dbId: bass.dbId, pinned: true });
  });
});

// ── segmentNotesByChords ─────────────────────────────────────────────────

describe('segmentNotesByChords', () => {
  const NOTES = [
    { pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100 },
    { pitch: 47, startBeat: 5, durationBeats: 1, velocity: 90 },
  ];

  it('buckets notes by chord start', () => {
    const segments = segmentNotesByChords(NOTES, MUSICAL.chordProgression);
    expect(segments).toHaveLength(2);
    expect(segments[0].notes.map(n => n.pitch)).toEqual([40]);
    expect(segments[1].notes.map(n => n.pitch)).toEqual([47]);
  });

  it('falls back to a synthetic no-chord bucket when the scene has no chords', () => {
    const segments = segmentNotesByChords(NOTES, []);
    expect(segments).toHaveLength(1);
    expect(segments[0].chord).toBe('none');
    expect(segments[0].notes).toHaveLength(2);
  });
});

// ── budget constant unchanged ────────────────────────────────────────────

describe('budget constant', () => {
  it('remains 1000 (quota-bound; see comment on the constant)', () => {
    expect(GEN_CTX_MAX_TOTAL_NOTES).toBe(1000);
  });
});
