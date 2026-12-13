/**
 * Track sound recipe — the shared cache-invalidation input.
 *
 * The rule under test: **if the user changes ANYTHING about how a track
 * sounds, the digest changes.** Panels persist a large part of a track's
 * sound outside the `tracks` row (`plugin_data`, keyed `track:<dbId>:<suffix>`)
 * — the drum sample, the sampler's zones, hat/tom interplay sources — and
 * every render cache was blind to all of it.
 *
 * The default is deliberately "this counts": a future panel that invents a
 * new per-track key is covered without editing this module, which is the
 * whole point. Only an explicit, justified denylist opts out.
 *
 * Real in-memory SQLite with all migrations — no DB mocks (CLAUDE.md).
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

import {
  trackPanelSoundDigest,
  trackSoundRecipeDigest,
  trackMidiDigest,
  trackDataKeyPrefix,
  NON_AUDIO_TRACK_DATA_SUFFIXES,
} from '../track-sound-recipe';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  seedSampleTrack,
  type ProjectSeed,
  type SceneSeed,
  type TrackSeed,
} from '../../../test/helpers/create-test-database';

const DRUM_PANEL = '@sas/drums';

describe('track-sound-recipe', () => {
  let db: Database.Database;
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db);
    scene = seedScene(db, project.id);
    track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-1',
      display_name: 'Kick',
      role: 'kicks',
    });
  });

  afterEach(() => {
    db.close();
  });

  function setTrackData(key: string, value: unknown, opts?: {
    pluginId?: string;
    projectId?: string;
    scope?: string;
    scopeId?: string;
  }): void {
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (plugin_id, project_id, scope, scope_id, key)
       DO UPDATE SET value = excluded.value`
    ).run(
      uuidv4(),
      opts?.pluginId ?? DRUM_PANEL,
      opts?.projectId ?? project.id,
      opts?.scope ?? 'scene',
      opts?.scopeId ?? scene.id,
      key,
      JSON.stringify(value)
    );
  }

  const digest = (): string | null => trackPanelSoundDigest(db, project.id, track.id);

  // ==========================================================================
  // The conditional-append contract
  // ==========================================================================

  it('is null when the track has no panel data — existing cache entries stay valid', () => {
    expect(digest()).toBeNull();
  });

  it('is stable across calls when nothing changed', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick_909.wav');
    expect(digest()).toBe(digest());
  });

  // ==========================================================================
  // The reported bug: the drum sample IS the sound
  // ==========================================================================

  it('changes when the drum sample changes', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick_909.wav');
    const first = digest();

    setTrackData(`track:${track.id}:samplePath`, '/samples/kick_808.wav');
    const second = digest();

    expect(first).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it('changes again on a SECOND sample swap (the reported "changed it twice" shape)', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/a.wav');
    const one = digest();
    setTrackData(`track:${track.id}:samplePath`, '/samples/b.wav');
    const two = digest();
    setTrackData(`track:${track.id}:samplePath`, '/samples/c.wav');
    const three = digest();

    expect(new Set([one, two, three]).size).toBe(3);
  });

  it('changes when the instrument sampler zones change', () => {
    const history = (samplePath: string): unknown => ({
      cursor: 0,
      entries: [{ label: 'Piano', descriptor: { zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127 }] } }],
    });
    setTrackData(`track:${track.id}:soundHistory`, history('/samples/piano-C3.wav'));
    const first = digest();

    setTrackData(`track:${track.id}:soundHistory`, history('/samples/rhodes-C3.wav'));
    expect(digest()).not.toBe(first);
  });

  it('changes for ANY per-track key — including one no panel has invented yet', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick.wav');
    const before = digest();

    // A future panel's per-track sound state. Nothing in this module knows
    // what it is; it must invalidate anyway.
    setTrackData(`track:${track.id}:someFuturePanelSoundKnob`, { drive: 0.8 });
    expect(digest()).not.toBe(before);
  });

  it('changes when a per-track key is REMOVED, not just edited', () => {
    setTrackData(`track:${track.id}:hatSource`, { source: 'closed' });
    const before = digest();

    db.prepare('DELETE FROM plugin_data WHERE key = ?').run(`track:${track.id}:hatSource`);
    expect(digest()).not.toBe(before);
    expect(digest()).toBeNull();
  });

  it('distinguishes two panels writing the same key name', () => {
    setTrackData(`track:${track.id}:fx`, { reverb: 0.3 }, { pluginId: '@sas/drums' });
    const oneWriter = digest();

    setTrackData(`track:${track.id}:fx`, { reverb: 0.3 }, { pluginId: '@sas/bass' });
    expect(digest()).not.toBe(oneWriter);
  });

  it('covers project-scoped per-track keys too (a scene-less track\'s external FX)', () => {
    setTrackData(`track:${track.id}:externalFx`, { fx: [] }, { scope: 'project', scopeId: '' });
    const before = digest();
    expect(before).not.toBeNull();

    setTrackData(`track:${track.id}:externalFx`, { fx: [{ name: 'Valhalla' }] }, {
      scope: 'project',
      scopeId: '',
    });
    expect(digest()).not.toBe(before);
  });

  // ==========================================================================
  // Scoping — one track's edit must not stale another's render
  // ==========================================================================

  it('ignores OTHER tracks\' keys', () => {
    const other = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-2',
      display_name: 'Snare',
    });
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick.wav');
    const before = digest();

    setTrackData(`track:${other.id}:samplePath`, '/samples/snare.wav');
    expect(digest()).toBe(before);
  });

  it('ignores a same-key row belonging to ANOTHER project', () => {
    const otherProject = seedProject(db, { name: 'Other' });
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick.wav');
    const before = digest();

    setTrackData(`track:${track.id}:samplePath`, '/samples/hijack.wav', {
      projectId: otherProject.id,
    });
    expect(digest()).toBe(before);
  });

  it('survives a .sasproj import — new track id + new scene id, SAME digest', () => {
    // Import regenerates every track and scene UUID and rewrites these keys
    // onto the new ids (`remapPluginDataTrackKey`). If the digest hashed the
    // key or the scope_id, importing a project would stale every render and
    // every freeze in it — the exact promise content-hash-service makes.
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick_909.wav');
    setTrackData(`track:${track.id}:soundHistory`, { cursor: 0, entries: [] });
    const beforeImport = digest();

    const importedScene = seedScene(db, project.id, { name: 'Imported' });
    const imported = seedTrack(db, {
      project_id: project.id,
      scene_id: importedScene.id,
      engine_track_id: 'eng-imported',
      display_name: 'Kick',
    });
    setTrackData(`track:${imported.id}:samplePath`, '/samples/kick_909.wav', {
      scopeId: importedScene.id,
    });
    setTrackData(`track:${imported.id}:soundHistory`, { cursor: 0, entries: [] }, {
      scopeId: importedScene.id,
    });

    expect(trackPanelSoundDigest(db, project.id, imported.id)).toBe(beforeImport);
  });

  it('is not fooled by a track id that PREFIXES another', () => {
    // `track:abc:` must not match `track:abcdef:…`.
    const shortId = 'abc';
    const longId = 'abcdef';
    setTrackData(`track:${longId}:samplePath`, '/samples/long.wav');
    expect(trackPanelSoundDigest(db, project.id, shortId)).toBeNull();
  });

  // ==========================================================================
  // The denylist — the only things that DON'T count
  // ==========================================================================

  it('ignores the generation prompt (typing it changes no audio; generating rewrites midi_hash)', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick.wav');
    const before = digest();

    setTrackData(`track:${track.id}:prompt`, 'a punchier 909 kick, please');
    expect(digest()).toBe(before);
  });

  it('ignores a free-text description', () => {
    setTrackData(`track:${track.id}:samplePath`, '/samples/kick.wav');
    const before = digest();

    setTrackData(`track:${track.id}:description`, 'the one from the demo');
    expect(digest()).toBe(before);
  });

  it('keeps the denylist tiny and explicit — anything else counts', () => {
    // A guard on the policy itself: this set is the ONLY escape hatch from
    // "every change invalidates". Growing it needs a deliberate edit here.
    expect([...NON_AUDIO_TRACK_DATA_SUFFIXES].sort()).toEqual(['description', 'prompt']);
  });

  it('exposes the key namespace panels write under', () => {
    expect(trackDataKeyPrefix('abc')).toBe('track:abc:');
  });

  // ==========================================================================
  // Full recipe digest (layer stems) — the tracks row half
  // ==========================================================================

  describe('trackSoundRecipeDigest (synth)', () => {
    const recipe = (): string => trackSoundRecipeDigest(db, project.id, track.id, 'synth');

    it.each([
      ['role', "UPDATE tracks SET role = 'bass' WHERE id = ?"],
      ['instrument id', "UPDATE tracks SET instrument_plugin_id = 'VST3-Diva' WHERE id = ?"],
      ['instrument name', "UPDATE tracks SET instrument_name = 'kick_808.wav' WHERE id = ?"],
      ['preset state', `UPDATE tracks SET preset_state = '{"cutoff":0.9}' WHERE id = ?`],
      ['MIDI', "UPDATE tracks SET midi_hash = 'midi-2' WHERE id = ?"],
      ['volume', 'UPDATE tracks SET volume = 0.31 WHERE id = ?'],
      ['pan', 'UPDATE tracks SET pan = -0.42 WHERE id = ?'],
      ['plugin type', "UPDATE tracks SET plugin_type = 'surge-xt' WHERE id = ?"],
    ])('changes when %s changes', (_label: string, sql: string) => {
      const before = recipe();
      db.prepare(sql).run(track.id);
      expect(recipe()).not.toBe(before);
    });

    it('changes when the panel-persisted sound changes', () => {
      const before = recipe();
      setTrackData(`track:${track.id}:samplePath`, '/samples/kick_808.wav');
      expect(recipe()).not.toBe(before);
    });

    it('always returns a digest, even for a track with nothing set', () => {
      expect(recipe()).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  // ==========================================================================
  // MIDI content — `midi_hash` is a dead column; `midi_data` is the truth
  // ==========================================================================

  describe('trackMidiDigest', () => {
    const midi = (): string | null => trackMidiDigest(db, project.id, track.id);

    it('is null for a track with no MIDI', () => {
      expect(midi()).toBeNull();
    });

    it('changes when the notes change', () => {
      const notes = (pitch: number): string =>
        JSON.stringify([{ pitch, startBeat: 0, durationBeats: 1, velocity: 100 }]);
      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(notes(36), track.id);
      const before = midi();

      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(notes(38), track.id);
      expect(before).not.toBeNull();
      expect(midi()).not.toBe(before);
    });

    it('distinguishes an EMPTIED clip from a track that never had notes', () => {
      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run('[]', track.id);
      expect(midi()).not.toBeNull();
    });

    it('does NOT rely on tracks.midi_hash, which nothing in the app writes', () => {
      // Guard on the reason this bug existed: every cache hashed midi_hash,
      // which is NULL on every real track (47/47 in the reporting project).
      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run('[{"pitch":36}]', track.id);
      const withData = midi();

      db.prepare('UPDATE tracks SET midi_hash = NULL WHERE id = ?').run(track.id);
      expect(midi()).toBe(withData);
      expect(withData).not.toBeNull();
    });

    it('falls back to midi_hash if anything ever starts populating it', () => {
      db.prepare('UPDATE tracks SET midi_hash = ? WHERE id = ?').run('legacy-hash', track.id);
      expect(midi()).toBe('legacy-hash');
    });

    it('feeds the full recipe digest (layer stems see MIDI edits)', () => {
      const recipe = (): string => trackSoundRecipeDigest(db, project.id, track.id, 'synth');
      const before = recipe();
      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run('[{"pitch":36}]', track.id);
      expect(recipe()).not.toBe(before);
    });
  });

  describe('trackSoundRecipeDigest (sample)', () => {
    it('changes when the sample file content (md5) changes', () => {
      const sampleTrack = seedSampleTrack(db, {
        project_id: project.id,
        scene_id: scene.id,
        engine_track_id: 'eng-sample-1',
      });
      const recipe = (): string =>
        trackSoundRecipeDigest(db, project.id, sampleTrack.id, 'sample');
      const before = recipe();

      db.prepare('UPDATE samples SET md5_hash = ? WHERE id = ?').run('new-md5', sampleTrack.sample_id);
      expect(recipe()).not.toBe(before);
    });

    it('changes when the sample track volume or pan changes (stems bake the fader)', () => {
      const sampleTrack = seedSampleTrack(db, {
        project_id: project.id,
        scene_id: scene.id,
        engine_track_id: 'eng-sample-2',
        volume: 0.8,
        pan: 0,
      });
      const recipe = (): string =>
        trackSoundRecipeDigest(db, project.id, sampleTrack.id, 'sample');

      const before = recipe();
      db.prepare('UPDATE sample_tracks SET volume = 0.4 WHERE id = ?').run(sampleTrack.id);
      const afterVolume = recipe();
      db.prepare('UPDATE sample_tracks SET pan = -0.5 WHERE id = ?').run(sampleTrack.id);

      expect(afterVolume).not.toBe(before);
      expect(recipe()).not.toBe(afterVolume);
    });
  });
});
