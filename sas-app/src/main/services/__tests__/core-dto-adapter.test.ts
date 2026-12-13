/**
 * @jest-environment node
 *
 * S-485 (L5 S3, doc 12 §2.3, risk K5): the core → DTO adapter. The renderer's readers take the legacy
 * `project-binding:get-current-project` shape; these tests pin that a core document reads in that shape, field for
 * field, with ids as identity and the chords as the app's dense per-slot grid.
 */
import { describe, it, expect } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument, type CoreScene } from '../core-document';
import {
  coreChordProgression,
  coreCurrentState,
  coreMusicalContext,
  coreSceneBars,
  coreSceneTimeSignature,
  currentProjectDto,
} from '../core-dto-adapter';
import { isDenseChordGrid } from '../../../shared/utils/chord-grid';
import { dbToSlider } from '../../../shared/utils/volume-conversion';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, preC8aProject, snapshot, songProject } from './fixtures/core-s3-transcripts';

const FETCHED_AT = Date.UTC(2026, 10, 5, 12, 0, 0);
const STATE = { id: PROJECT_REF_ID, path: PACKAGE_PATH, name: 'Song' };

function doc(raw: Record<string, unknown> = snapshot({ seq: 3 })): CoreDocument {
  const r = parseCoreSnapshot(raw, FETCHED_AT);
  if (!r.ok) throw new Error(`${r.path}: ${r.why}`);
  return r.value;
}

function scene(d: CoreDocument, id: string): CoreScene {
  const s = d.project.decks.flatMap((x) => x.scenes).find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
}

/** The keys the legacy handler writes on each track and scene (handlers/project-binding.ts). */
const LEGACY_TRACK_KEYS = [
  'id', 'name', 'displayName', 'display_name', 'guid', 'index', 'prompt', 'role',
  'bindingStatus', 'binding_status', 'sceneId', 'scene_id', 'parentFolderGuid', 'parent_folder_guid',
  'generationVersion', 'generation_version', 'updatedAt', 'updated_at', 'createdAt', 'muted', 'soloed', 'volume',
  'pan', 'errorMessage', 'errorAt',
];
const LEGACY_SCENE_KEYS = [
  'id', 'name', 'display_name', 'displayName', 'position', 'color', 'chord_progression', 'length_bars', 'bars',
  'start_bar', 'engine_folder_id', 'collapsed', 'created_at', 'extracted_bpm', 'genre', 'contract_prompt', 'scene_type',
  'sceneType', 'transition_from_scene_id', 'transitionFromSceneId', 'transition_to_scene_id', 'transitionToSceneId',
];
const LEGACY_PROJECT_KEYS = [
  'id', 'name', 'tempo', 'timeSignature', 'path', 'guid', 'tracks', 'lastSyncAt', 'key', 'chordProgression', 'scenes',
  'active_scene_id', 'target_scene_id', 'audioTracks',
];

describe('currentProjectDto', () => {
  const dto = currentProjectDto(doc(), STATE);
  const project = dto.project as Record<string, unknown> & { tracks: Array<Record<string, unknown>>; scenes: Array<Record<string, unknown>> };

  it('carries every key the legacy handler writes', () => {
    expect(dto.success).toBe(true);
    for (const k of LEGACY_PROJECT_KEYS) expect(project).toHaveProperty(k);
    for (const t of project.tracks) for (const k of LEGACY_TRACK_KEYS) expect(t).toHaveProperty(k);
    for (const s of project.scenes) for (const k of LEGACY_SCENE_KEYS) expect(s).toHaveProperty(k);
  });

  it('the project: id is the core ref id, guid the package uuid, meter as N/D', () => {
    expect(project).toMatchObject({
      id: PROJECT_REF_ID,
      name: 'Song',
      tempo: 120,
      timeSignature: '4/4',
      path: PACKAGE_PATH,
      guid: IDS.project,
      active_scene_id: IDS.verse,
      target_scene_id: null,
      audioTracks: [],
      kind: 'core',
      seq: 3,
      readOnly: false,
    });
  });

  it('tracks: ids are identity (id = guid = engine id), every track bound, volume as the UI slider', () => {
    expect(project.tracks.map((t) => t.name)).toEqual(['Bass', 'Drums', 'Synth Lead', 'Synth Lead 2', 'Pad']);
    const bass = project.tracks[0] ?? {};
    expect(bass).toMatchObject({
      id: IDS.bass,
      guid: IDS.bass,
      displayName: 'Bass',
      display_name: 'Bass',
      role: 'bass',
      bindingStatus: 'bound',
      sceneId: IDS.verse,
      scene_id: IDS.verse,
      parentFolderGuid: IDS.verse,
      index: 0,
      muted: false,
      soloed: false,
      pan: 0,
      // S3 / M12: null, so the renderer's merge keeps an in-memory prompt (the core holds none yet).
      updated_at: null,
      updatedAt: null,
    });
    expect(bass.volume).toBeCloseTo(dbToSlider(-6), 10);
    expect(project.tracks[1]?.parentFolderGuid).toBe(IDS.drumBus);
    expect(project.tracks[3]).toMatchObject({ muted: true });
    expect(project.tracks[4]).toMatchObject({ sceneId: IDS.chorus, index: 4 });
    expect(new Set(project.tracks.map((t) => t.id)).size).toBe(project.tracks.length);
  });

  it('scenes: name is the uuid (the legacy convention), displayName the user name, meter and kind carried', () => {
    expect(project.scenes.map((s) => [s.name, s.displayName, s.position])).toEqual([
      [IDS.verse, 'Verse', 0],
      [IDS.chorus, 'Chorus', 1],
      [IDS.transition, 'Verse to Chorus', 2],
    ]);
    // S7: a scene without chords carries the core's (empty) progression, never null (the renderer would put its
    // default C F G Am there); its key is its own.
    expect(project.scenes[1]).toMatchObject({
      length_bars: 8,
      bars: 8,
      time_signature: '3/4',
      scene_type: 'scene',
      chord_progression: { chords: [], key: { tonic: 'A', mode: 'minor' }, keyless: false, incomplete: false },
      deckId: 'loop-a',
    });
    expect(project.scenes[2]).toMatchObject({
      scene_type: 'transition',
      sceneType: 'transition',
      transitionFromSceneId: IDS.verse,
      transition_to_scene_id: IDS.chorus,
      engine_folder_id: IDS.transition,
    });
  });

  it('the project-level key and chords describe loop-a\'s active scene', () => {
    expect(project.key).toBe('C major');
    expect(project.chordProgression).toMatchObject({ key: { tonic: 'C', mode: 'major' }, barsPerChord: 1, locked: true, seed: 7 });
    const active = currentProjectDto(doc(snapshot({ seq: 3, activeA: IDS.chorus })), STATE).project;
    expect(active.key).toBe('A minor');
    expect(active.chordProgression).toBeNull();
  });

  it('S7 / M15: no key means no key: null at the project level and on the progression', () => {
    const p = songProject();
    const verse = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] ?? {};
    verse.key = null;
    const dto = currentProjectDto(doc(snapshot({ seq: 1, project: p })), STATE).project as Record<string, unknown> & { scenes: Array<Record<string, unknown>> };
    expect(dto.key).toBeNull();
    // Round 3 S-D / M-g: null, never a sentinel the renderer could read as a key.
    expect(dto.scenes[0]?.chord_progression).toMatchObject({ key: null, keyless: true });
    expect(dto.chordProgression).toBeNull();
    expect((dto.scenes[0]?.chord_progression as { chords: unknown[] }).chords).toHaveLength(16);
  });

  it('S10: the decks keep their scenes (and the flat list stays)', () => {
    expect(project.decks).toEqual([
      { id: 'loop-a', vcaDb: 0, sceneIds: [IDS.verse, IDS.chorus, IDS.transition], activeSceneId: IDS.verse, muted: false },
      { id: 'loop-b', vcaDb: 0, sceneIds: [], activeSceneId: null, muted: false },
    ]);
    expect(project.scenes.every((s) => s.deckId === 'loop-a')).toBe(true);
  });

  it('S4: the session\'s read-only state (writeFailed) shows even when the snapshot says writable', () => {
    expect(currentProjectDto(doc(), { ...STATE, readOnly: true }).project.readOnly).toBe(true);
  });

  it('S6: a scene of an unknown kind is shown as a plain scene, flagged', () => {
    const p = songProject();
    const verse = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] ?? {};
    verse.kind = { type: 'interlude' };
    const s0 = (currentProjectDto(doc(snapshot({ seq: 1, project: p })), STATE).project.scenes as Array<Record<string, unknown>>)[0];
    expect(s0).toMatchObject({ scene_type: 'scene', unknownKind: 'interlude' });
  });

  it('a read-only document says so', () => {
    const ro = currentProjectDto(doc(snapshot({ seq: 3, mode: 'reader' })), STATE).project;
    expect(ro.readOnly).toBe(true);
  });

  it('a pre-C-8a core: no chords, plain scenes', () => {
    const p = currentProjectDto(doc(snapshot({ seq: 1, project: preC8aProject() })), STATE).project as { scenes: Array<Record<string, unknown>>; key: unknown };
    expect(p.scenes.every((s) => (s.chord_progression as { chords: unknown[] }).chords.length === 0 && s.scene_type === 'scene')).toBe(true);
    expect(p.key).toBeNull();
  });
});

describe('coreChordProgression: segments → the dense per-slot grid', () => {
  it('Verse (4/4, C | F | G G merged): 16 slots, position === index, barsPerChord 1', () => {
    const { progression, incomplete } = coreChordProgression(scene(doc(), IDS.verse));
    expect(incomplete).toBe(false);
    expect(progression?.chords).toHaveLength(16);
    expect(isDenseChordGrid(progression?.chords, 4, 4)).toBe(true);
    expect(progression?.chords.map((c) => c.root).join('')).toBe('CCCCFFFFGGGGGGGG');
    expect(progression?.barsPerChord).toBe(1);
    expect(progression?.id).toBe(IDS.verse);
  });

  it('two-bar chords → barsPerChord 2', () => {
    const p = songProject();
    const verse = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] ?? {};
    verse.chords = { locked: false, seed: null, segments: [
      { start: 0, end: 384_000, root: 'A', quality: 'min' },
      { start: 384_000, end: 768_000, root: 'E', quality: 'min' },
    ] };
    const { progression } = coreChordProgression(scene(doc(snapshot({ seq: 1, project: p })), IDS.verse));
    expect(progression?.barsPerChord).toBe(2);
    expect(progression?.chords.map((c) => `${c.root}:${c.quality}`).slice(7, 9)).toEqual(['A:min', 'E:min']);
  });

  it('a 3/4 scene: a slot is a quarter, 3 per bar', () => {
    const p = songProject();
    const chorus = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[1] ?? {};
    chorus.chords = { locked: false, seed: 3, segments: [
      { start: 0, end: 4 * 144_000, root: 'A', quality: 'min' },
      { start: 4 * 144_000, end: 7 * 144_000, root: 'F', quality: 'maj' },
      // A sub-bar change: one slot of E at the end of bar 8.
      { start: 7 * 144_000, end: 8 * 144_000 - 48_000, root: 'G', quality: 'maj' },
      { start: 8 * 144_000 - 48_000, end: 8 * 144_000, root: 'E', quality: '7' },
    ] };
    const { progression } = coreChordProgression(scene(doc(snapshot({ seq: 1, project: p })), IDS.chorus));
    expect(progression?.chords).toHaveLength(24);
    expect(isDenseChordGrid(progression?.chords, 8, 3)).toBe(true);
    expect(progression?.chords[23]).toEqual({ root: 'E', quality: '7', position: 23 });
    expect(progression?.barsPerChord).toBe(1);
    expect(progression?.key).toEqual({ tonic: 'A', mode: 'minor' });
  });

  it('segments that leave a slot uncovered read as no progression, flagged incomplete', () => {
    const p = songProject();
    const verse = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] ?? {};
    verse.chords = { locked: false, seed: null, segments: [{ start: 192_000, end: 768_000, root: 'D', quality: 'min' }] };
    const d = doc(snapshot({ seq: 1, project: p }));
    const r = coreChordProgression(scene(d, IDS.verse));
    expect(r.incomplete).toBe(true);
    // No fake progression: no grid, and the segments name the gap (slots 0-3 hold nothing).
    expect(r.progression).toMatchObject({ chords: [], incomplete: true, chordSegments: [{ startSlot: 4, endSlot: 16, root: 'D', quality: 'min' }] });
    const dtoScene = (currentProjectDto(d, STATE).project.scenes as Array<Record<string, unknown>>)[0];
    expect(dtoScene).toMatchObject({ chord_progression: { chords: [], incomplete: true }, chordProgressionIncomplete: true });
  });
});

describe('scene reads', () => {
  const d = doc();
  it('bars and time signature by scene id', () => {
    expect(coreSceneBars(d, IDS.chorus)).toEqual({ success: true, bars: 8 });
    expect(coreSceneTimeSignature(d, IDS.chorus)).toEqual({ success: true, timeSignature: '3/4' });
    expect(coreSceneBars(d, 'nope')).toEqual({ success: false, error: 'Scene not found in current project' });
    expect(coreSceneTimeSignature(d, 'nope').success).toBe(false);
  });
});

describe('coreCurrentState / coreMusicalContext', () => {
  const d = doc();
  it('the prerequisite state: scenes by uuid, tracks with scene and role, rack sizes, decks', () => {
    const s = coreCurrentState(d, STATE);
    expect(s.boundProject).toEqual({ id: PROJECT_REF_ID, name: 'Song', activeSceneId: IDS.verse });
    expect(s.scenes).toEqual([
      { id: IDS.verse, name: IDS.verse },
      { id: IDS.chorus, name: IDS.chorus },
      { id: IDS.transition, name: IDS.transition },
    ]);
    expect(s.tracks[0]).toEqual({ id: IDS.bass, name: 'Bass', sceneId: IDS.verse, role: 'bass', muted: false, solo: false });
    expect(s.trackPluginCounts[IDS.lead]).toBe(4);
    expect(s.decks).toEqual({ 'loop-a': { hasClip: true, clipKind: 'scene' }, 'loop-b': { hasClip: false } });
  });

  it('the musical context of the active scene', () => {
    expect(coreMusicalContext(d)).toMatchObject({
      // N5: the legacy keys (inspect-tools readMusicalContext).
      bpm: 120,
      chord_progression: 'Cmaj - Fmaj - Gmaj',
      sceneId: IDS.verse,
      tempo: 120,
      timeSignature: '4/4',
      bars: 4,
      key: 'C major',
      chords: [
        { chord: 'C:maj', startSlot: 0, endSlot: 4 },
        { chord: 'F:maj', startSlot: 4, endSlot: 8 },
        { chord: 'G:maj', startSlot: 8, endSlot: 16 },
      ],
      locked: true,
    });
  });
});
