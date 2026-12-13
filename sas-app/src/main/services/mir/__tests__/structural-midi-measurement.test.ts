/**
 * S-389 — structural-1 (the pure DB reader) and midi-1 (the existing TS harmony checkers) on seeded
 * in-memory SQLite. Project scoping: another project's rows that reuse the same scene id never leak.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type Database from 'better-sqlite3';

import { measureStructural } from '../structural-measurement';
import { chordSlotToString, measureMidi } from '../midi-measurement';
import { createMirTestDb, seedProject, seedScene, seedTrack } from './mir-test-db';

let db: Database.Database;

beforeEach(() => {
  db = createMirTestDb();
  seedProject(db, 'p1', 124);
  seedProject(db, 'p2', 90);
  seedScene(db, {
    projectId: 'p1',
    sceneId: 's1',
    name: 'Chorus',
    bars: 16,
    timeSignature: '4/4',
    genre: 'breakbeat',
    key: { tonic: 'C', mode: 'minor' },
    chords: [
      { root: 'C', quality: 'min', position: 0 },
      { root: 'C', quality: 'min', position: 1 },
      { root: 'C', quality: 'min', position: 2 },
      { root: 'C', quality: 'min', position: 3 },
      { root: 'G', quality: 'min', position: 4 },
      { root: 'G', quality: 'min', position: 5 },
      { root: 'G', quality: 'min', position: 6 },
      { root: 'G', quality: 'min', position: 7 },
    ],
  });
  seedTrack(db, {
    projectId: 'p1',
    sceneId: 's1',
    id: 't-bass',
    name: 'Bass',
    role: 'bass',
    pluginId: '@signalsandsorcery/bass-generator',
    presetName: 'Sub Wobble',
    notes: [
      { pitch: 36, startTime: 0 },
      { pitch: 43, startTime: 4 },
    ],
    index: 1,
  });
  seedTrack(db, {
    projectId: 'p1',
    sceneId: 's1',
    id: 't-drums',
    name: 'Drums',
    role: 'drums',
    pluginId: '@signalsandsorcery/drum-generator',
    notes: [{ pitch: 36, startTime: 0 }],
    index: 0,
  });
  seedTrack(db, { projectId: 'p1', sceneId: 's1', id: 't-gone', name: 'Gone', role: 'lead', deleted: true });
  // Another project reusing the scene id string: must never be read for p1.
  seedTrack(db, { projectId: 'p2', sceneId: 's1', id: 't-foreign', name: 'Foreign', role: 'vocals', pluginId: 'x' });
  db.exec(`
    INSERT INTO samples (id, filename, original_path, category, tags, origin)
      VALUES ('smp-1', 'sax_riff_120.wav', '/packs/sax_riff_120.wav', 'synth', '["sax","riff"]', 'pack');
    INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, display_name) VALUES ('st-1', 'p1', 's1', 'smp-1', 'Sax Riff');
    INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, display_name) VALUES ('st-x', 'p2', 's1', 'smp-1', 'Foreign');
    INSERT INTO audio_tracks (id, project_id, scene_id, display_name, plugin_id) VALUES ('at-1', 'p1', 's1', 'Vox take', '@signalsandsorcery/recorder');
  `);
});

describe('structural-1', () => {
  it('reads the scene as stored: geometry, project tempo, contract key, genre, roles and every live track', () => {
    const m = measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: null });
    expect(m.status).toBe('ok');
    expect(m.subject).toMatchObject({ kind: 'scene', sceneId: 's1', trackId: null, recipe: null, grid: { bpm: 124, bars: 16, timeSignature: '4/4' } });
    expect(m.subject.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.producedBy).toEqual({ tool: 'sas-app', command: 'structural-reader' });
    expect(m.values).toMatchObject({
      sceneName: 'Chorus',
      bars: 16,
      timeSignature: '4/4',
      meterNumerator: 4,
      meterDenominator: 4,
      bpm: 124,
      key: { tonic: 'C', mode: 'minor' },
      genre: 'breakbeat',
      roles: ['bass', 'drums', 'synth'],
      trackCount: 4,
    });
    const tracks = (m.values as { tracks: Array<Record<string, unknown>> }).tracks;
    expect(tracks.map((t) => t.id)).toEqual(['t-drums', 't-bass', 'st-1', 'at-1']);
    expect(tracks[1]).toMatchObject({ kind: 'synth', role: 'bass', pluginId: '@signalsandsorcery/bass-generator', presetName: 'Sub Wobble', hasNotes: true });
    expect(tracks[2]).toMatchObject({
      kind: 'sample',
      role: 'synth',
      sampleCategory: 'synth',
      sampleTags: ['sax', 'riff'],
      sampleOrigin: 'pack',
      sampleFilename: 'sax_riff_120.wav',
    });
    expect(tracks[3]).toMatchObject({ kind: 'audio', pluginId: '@signalsandsorcery/recorder', role: null });
    expect(JSON.stringify(m.values)).not.toMatch(/Foreign|t-gone|vocals/);
  });

  it('narrows to one track', () => {
    const m = measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: 't-bass' });
    expect(m.subject).toMatchObject({ kind: 'track', trackId: 't-bass' });
    expect(m.values).toMatchObject({ roles: ['bass'], trackCount: 1, bars: 16 });
  });

  it('the subject hash is the facts: unchanged facts → same hash; any stored change → a new one', () => {
    const a = measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: null });
    const b = measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: null });
    expect(b.subject.sha256).toBe(a.subject.sha256);
    db.prepare(`UPDATE loop_sections SET length_bars = 8 WHERE id = 's1' AND project_id = 'p1'`).run();
    expect(measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: null }).subject.sha256).not.toBe(a.subject.sha256);
  });

  it('a scene of another project, or a track not in the scene, is an error measurement (never a throw)', () => {
    expect(measureStructural(db, { projectId: 'p2', sceneId: 's1', trackId: null })).toMatchObject({
      status: 'error',
      values: null,
      reason: expect.stringContaining('not a scene of this project'),
    });
    expect(measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: 't-foreign' })).toMatchObject({ status: 'error' });
  });

  it('a project without a tempo reads bpm null and no grid', () => {
    db.prepare(`UPDATE projects SET tempo = NULL WHERE id = 'p1'`).run();
    const m = measureStructural(db, { projectId: 'p1', sceneId: 's1', trackId: null });
    expect(m.values).toMatchObject({ bpm: null });
    expect(m.subject.grid).toBeNull();
  });
});

describe('midi-1', () => {
  it('chordKey from the contract chords (detectKey) and chord/note consistency of the harmonic tracks only', () => {
    const m = measureMidi(db, { projectId: 'p1', sceneId: 's1' });
    expect(m.status).toBe('ok');
    expect(m.values).toMatchObject({
      chordCount: 8,
      harmonicTrackCount: 1, // bass; drums are not harmonic, the deleted lead and the foreign vocals are out
      chords: ['C:min', 'C:min', 'C:min', 'C:min', 'G:min', 'G:min', 'G:min', 'G:min'],
      consistency: { consistent: true, judgedBars: 2, mismatchBars: [] },
    });
    const chordKey = (m.values as { chordKey: { tonic: string; mode: string } | null }).chordKey;
    expect(chordKey?.tonic).toBeDefined();
    expect(m.params).toEqual({ beatsPerBar: 4 });
  });

  it('flags a bar whose notes are foreign to the contract chord', () => {
    db.prepare(`UPDATE tracks SET midi_data = ? WHERE id = 't-bass'`).run(
      JSON.stringify({ notes: [{ pitch: 37, startTime: 0 }, { pitch: 38, startTime: 1 }, { pitch: 43, startTime: 4 }] })
    );
    const m = measureMidi(db, { projectId: 'p1', sceneId: 's1' });
    expect(m.values).toMatchObject({ consistency: { consistent: false, mismatchBars: [1] } });
  });

  it('nothing to judge → insufficient_signal; another project → error', () => {
    seedScene(db, { projectId: 'p1', sceneId: 's-empty' });
    expect(measureMidi(db, { projectId: 'p1', sceneId: 's-empty' })).toMatchObject({ status: 'insufficient_signal' });
    expect(measureMidi(db, { projectId: 'p2', sceneId: 's1' })).toMatchObject({ status: 'error' });
  });

  it('chordSlotToString normalises the stored shapes', () => {
    expect(chordSlotToString('A:min')).toBe('A:min');
    expect(chordSlotToString({ root: 'F#', quality: '' })).toBe('F#:maj');
    expect(chordSlotToString('Am')).toBeNull();
    expect(chordSlotToString({ quality: 'min' })).toBeNull();
  });
});
