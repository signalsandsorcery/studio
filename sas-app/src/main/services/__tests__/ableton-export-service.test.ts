/**
 * Unit tests for the Ableton export bundle producer.
 *
 * Exercises the testable core (`exportSceneToAbletonBundle` /
 * `exportProjectToAbletonBundle`) with an in-memory DB plus fakes for the
 * audio render + MIDI read — no Electron, no live engine. Verifies the
 * scene.json manifest shape, the per-layer track→clip mapping (drums/
 * instruments/synths = audio + MIDI; loops/stems = audio only), and that the
 * WAV/MID files actually land on disk.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

import type Database from 'better-sqlite3';

import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  seedSampleTrack,
} from '../../../test/helpers/create-test-database';
import {
  exportSceneToAbletonBundle,
  exportProjectToAbletonBundle,
  readBusRecipesFromDb,
  type AbletonExportDeps,
} from '../ableton-export-service';
import type { AbletonExportManifest, AbletonMix } from '../../../shared/types/ableton-export.types';
import type { LayerStem } from '../../../shared/types/transition-plan.types';
import type { MidiClipInput } from '../../utils/midi-file-writer';

const DRUM = '@signalsandsorcery/drum-generator';
const INSTR = '@signalsandsorcery/instrument-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';
const ENSEMBLE = '@signalsandsorcery/ensemble-generator';
const PAD = '@signalsandsorcery/pad-generator';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ableton-export-test-'));
});
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// --- fakes / fixtures -------------------------------------------------------

function makeWav(label: string): string {
  const p = path.join(tmpRoot, `${label}-${uuidv4()}.wav`);
  fs.writeFileSync(p, Buffer.from('RIFFfake-wav-data', 'utf8'));
  return p;
}

function midiClip(): MidiClipInput {
  return {
    startTime: 0,
    endTime: 4,
    notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }],
  };
}

function fakeStem(trackId: string, filePath: string): LayerStem {
  return { trackId, filePath } as unknown as LayerStem;
}

function insertAudioTrack(
  db: Database.Database,
  args: { projectId: string; sceneId: string; displayName: string; processedPath: string }
): string {
  const id = uuidv4();
  db.prepare(
    `INSERT INTO audio_tracks (id, project_id, scene_id, display_name, processed_file_path, binding_status)
     VALUES (?, ?, ?, ?, ?, 'bound')`
  ).run(id, args.projectId, args.sceneId, args.displayName, args.processedPath);
  return id;
}

function makeDeps(
  db: Database.Database,
  wavByTrackId: Map<string, string>,
  midiEngineIds: Set<string>,
  mixByEngineId: Map<string, AbletonMix> = new Map(),
  /** When provided, every renderSceneAudio call logs its (sceneId, params) here. */
  renderCalls?: Array<{ sceneId: string; params: { bpm: number; bars: number; sampleRate: number; timeSignature: string } }>
): AbletonExportDeps {
  return {
    db,
    appVersion: '9.9.9',
    renderSceneAudio: async (projectId, sceneId, params, onTrack) => {
      renderCalls?.push({ sceneId, params });
      const rows = [
        ...(db
          .prepare("SELECT id FROM tracks WHERE project_id=? AND scene_id=? AND binding_status!='deleted'")
          .all(projectId, sceneId) as Array<{ id: string }>),
        ...(db
          .prepare("SELECT id FROM sample_tracks WHERE project_id=? AND scene_id=? AND binding_status!='deleted'")
          .all(projectId, sceneId) as Array<{ id: string }>),
      ];
      const stems = rows
        .filter((r) => wavByTrackId.has(r.id))
        .map((r) => fakeStem(r.id, wavByTrackId.get(r.id)!));
      stems.forEach((s, i) => onTrack?.(i + 1, stems.length, s.trackId));
      return stems;
    },
    readMidiNotes: async (engineTrackId) =>
      midiEngineIds.has(engineTrackId) ? [midiClip()] : null,
    readMix: async (engineTrackId) => mixByEngineId.get(engineTrackId) ?? null,
  };
}

/** Build a full 5-layer scene; registers render/MIDI fakes into the maps. */
function buildFullScene(
  db: Database.Database,
  projectId: string,
  wavByTrackId: Map<string, string>,
  midiEngineIds: Set<string>,
  opts: { name: string; bars: number; bpm: string | null; key: string | null; timeSignature?: string }
): string {
  const scene = seedScene(db, projectId, {
    name: opts.name.toLowerCase(),
    display_name: opts.name,
    length_bars: opts.bars,
    ...(opts.timeSignature !== undefined ? { time_signature: opts.timeSignature } : {}),
  });
  db.prepare('UPDATE loop_sections SET extracted_bpm = ?, extracted_key = ? WHERE id = ?').run(
    opts.bpm,
    opts.key,
    scene.id
  );

  const layers: Array<{ name: string; plugin: string; role: string }> = [
    { name: 'Drums', plugin: DRUM, role: 'kicks' },
    { name: 'Bass', plugin: INSTR, role: 'bass' },
    { name: 'Lead', plugin: SYNTH, role: 'lead' },
  ];
  for (const l of layers) {
    const engineId = `eng-${l.name}-${scene.id}`;
    const t = seedTrack(db, {
      project_id: projectId,
      scene_id: scene.id,
      engine_track_id: engineId,
      display_name: l.name,
      plugin_id: l.plugin,
      role: l.role,
      content_type: 'midi',
    });
    wavByTrackId.set(t.id, makeWav(l.name));
    midiEngineIds.add(engineId);
  }

  const loop = seedSampleTrack(db, {
    project_id: projectId,
    scene_id: scene.id,
    engine_track_id: `eng-loop-${scene.id}`,
    display_name: 'Loop 1',
  });
  wavByTrackId.set(loop.id, makeWav('Loop'));

  insertAudioTrack(db, {
    projectId,
    sceneId: scene.id,
    displayName: 'Texture',
    processedPath: makeWav('Texture'),
  });

  return scene.id;
}

function readManifest(outputDir: string): AbletonExportManifest {
  return JSON.parse(fs.readFileSync(path.join(outputDir, 'scene.json'), 'utf8')) as AbletonExportManifest;
}

/** The 4 payload bytes [nn, dd, cc, bb] of the SMF FF 58 meta event, or null if absent. */
function findTimeSigPayload(bytes: Buffer): number[] | null {
  for (let i = 0; i < bytes.length - 6; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0x58 && bytes[i + 2] === 0x04) {
      return [bytes[i + 3], bytes[i + 4], bytes[i + 5], bytes[i + 6]];
    }
  }
  return null;
}

// --- tests ------------------------------------------------------------------

describe('exportSceneToAbletonBundle', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(() => db.close());

  it('writes per-track mix (pan + volume) from readMix; omits mix when unavailable', async () => {
    const project = seedProject(db, { name: 'Mixy', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 4,
      bpm: '120',
      key: null,
    });
    // buildFullScene assigns deterministic engine ids: `eng-<Name>-<sceneId>`.
    const mixByEngineId = new Map<string, AbletonMix>([
      [`eng-Drums-${sceneId}`, { volume: 0.5, pan: -0.75 }],
    ]);

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(
      makeDeps(db, wavByTrackId, midiEngineIds, mixByEngineId),
      { projectId: project.id, sceneId, outputDir }
    );
    expect(result.success).toBe(true);

    const byName = Object.fromEntries(
      readManifest(outputDir).scenes[0].tracks.map((t) => [t.name, t])
    );
    // Drums had a mix → carried verbatim onto the track entry.
    expect(byName['Drums'].mix).toEqual({ volume: 0.5, pan: -0.75 });
    // A bound track whose engine id wasn't in the map → readMix returned null → no mix field.
    expect(byName['Bass'].mix).toBeUndefined();
    // The stem track has no engine_track_id → readMix never called → no mix field.
    expect(byName['Texture'].mix).toBeUndefined();
  });

  it('names musicians give: every file is where the manifest says, by names other programs open, with its sound and notes', async () => {
    const project = seedProject(db, { name: 'Names', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'wait', display_name: 'Wait...', length_bars: 4 });
    const names = ['Aux', 'aux', '\u30d9\u30fc\u30b9 \u4f4e\u97f3', 'Caf\u00e9 Pad', 'AC/DC: "Lead"?'];
    const wavs = new Map<string, string>();
    const midi = new Set<string>();
    for (const [i, name] of names.entries()) {
      const t = seedTrack(db, { project_id: project.id, scene_id: scene.id, engine_track_id: `eng-${i}`, display_name: name, plugin_id: SYNTH, role: 'lead', content_type: 'midi' });
      const wav = makeWav(`src-${i}`);
      fs.writeFileSync(wav, `sound ${i}`);
      wavs.set(t.id, wav);
      midi.add(`eng-${i}`);
    }
    const outputDir = path.join(tmpRoot, `out ${uuidv4()} \u00fc`);
    const result = await exportSceneToAbletonBundle(
      { ...makeDeps(db, wavs, midi), readMidiNotes: async () => [{ ...midiClip(), notes: [60, 64, 67].map((pitch) => ({ ...midiClip().notes[0], pitch })) }] },
      { projectId: project.id, sceneId: scene.id, outputDir }
    );
    expect(result.warnings).toEqual([]);
    const tracks = readManifest(outputDir).scenes[0].tracks;
    expect(tracks.map((t) => t.name).sort()).toEqual([...names].sort());
    expect(new Set(tracks.map((t) => t.audio!.toLowerCase())).size).toBe(names.length);
    for (const t of tracks) {
      for (const rel of [t.audio!, t.midi!]) {
        expect(rel).not.toContain('\\');
        for (const part of rel.split('/')) {
          expect(part).not.toMatch(/[. ]$/);
          expect(part).not.toMatch(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i);
        }
      }
      expect(fs.readFileSync(path.join(outputDir, t.audio!), 'utf8')).toBe(`sound ${names.indexOf(t.name)}`);
      const smf = fs.readFileSync(path.join(outputDir, t.midi!));
      expect(smf.includes(Buffer.from(t.name, 'utf8'))).toBe(true);
      // The first chord starts together (no time between its notes), and the file ends once.
      expect(smf.includes(Buffer.from([0, 0x90, 60, 100, 0, 0x90, 64, 100, 0, 0x90, 67, 100]))).toBe(true);
      expect(smf.indexOf(Buffer.from([0xff, 0x2f, 0]))).toBe(smf.length - 3);
    }
  });

  it('produces a manifest with the 8-clip layout (audio+MIDI for the 3 MIDI layers, audio-only for loops/stems)', async () => {
    const project = seedProject(db, { name: 'My Set', tempo: 128 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 8,
      bpm: '90',
      key: 'G major',
    });

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, wavByTrackId, midiEngineIds), {
      projectId: project.id,
      sceneId,
      outputDir,
    });

    expect(result.success).toBe(true);
    expect(result.sceneCount).toBe(1);
    expect(result.trackCount).toBe(5);

    const manifest = readManifest(outputDir);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.generator).toContain('9.9.9');
    expect(manifest.project).toBe('My Set');
    expect(manifest.tempoBpm).toBe(128); // project-global tempo

    expect(manifest.scenes).toHaveLength(1);
    const scene = manifest.scenes[0];
    expect(scene.name).toBe('Verse');
    expect(scene.bars).toBe(8);
    expect(scene.tempoBpm).toBe(128); // project-global tempo OVERRIDES the per-scene extracted bpm (90)
    expect(scene.key).toBe('G major');
    expect(scene.timeSig).toEqual([4, 4]);
    expect(scene.timeSignature).toBe('4/4'); // per-scene meter (default)
    expect(scene.tracks).toHaveLength(5);

    const byName = Object.fromEntries(scene.tracks.map((t) => [t.name, t]));
    // 3 MIDI layers → audio + MIDI
    for (const [name, layer] of [['Drums', 'drums'], ['Bass', 'instruments'], ['Lead', 'synths']] as const) {
      expect(byName[name].layer).toBe(layer);
      expect(byName[name].audio).toBeTruthy();
      expect(byName[name].midi).toBeTruthy();
    }
    // Inline notes accompany the 3 MIDI layers (clip-relative); none for loops/stems.
    expect(byName['Drums'].notes?.length).toBeGreaterThan(0);
    expect(byName['Drums'].notes![0]).toMatchObject({ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 });
    expect(byName['Loop 1'].notes).toBeUndefined();
    expect(byName['Texture'].notes).toBeUndefined();

    // loops/stems → audio only
    expect(byName['Loop 1'].layer).toBe('loops');
    expect(byName['Loop 1'].audio).toBeTruthy();
    expect(byName['Loop 1'].midi).toBeUndefined();
    expect(byName['Texture'].layer).toBe('stems');
    expect(byName['Texture'].audio).toBeTruthy();
    expect(byName['Texture'].midi).toBeUndefined();

    // 8 clips total: 5 audio + 3 MIDI
    expect(scene.tracks.filter((t) => t.audio)).toHaveLength(5);
    expect(scene.tracks.filter((t) => t.midi)).toHaveLength(3);

    // Files actually exist on disk; MIDI is a real SMF (starts with "MThd").
    for (const t of scene.tracks) {
      if (t.audio) expect(fs.existsSync(path.join(outputDir, t.audio))).toBe(true);
      if (t.midi) {
        const midiPath = path.join(outputDir, t.midi);
        expect(fs.existsSync(midiPath)).toBe(true);
        expect(fs.readFileSync(midiPath).subarray(0, 4).toString('latin1')).toBe('MThd');
      }
    }
  });

  it('omits unbound tracks and warns; includes audio-only when MIDI is empty', async () => {
    const project = seedProject(db, { name: 'P', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'verse', display_name: 'Verse', length_bars: 4 });

    // Synth with audio but NO MIDI (engine id not registered) → audio only + warning.
    const synth = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-synth',
      display_name: 'Lead',
      plugin_id: SYNTH,
      role: 'lead',
    });
    // Fully unbound track (no engine id, no rendered audio) → omitted entirely.
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: null,
      display_name: 'Ghost',
      plugin_id: DRUM,
      role: 'kicks',
    });

    const wavByTrackId = new Map<string, string>([[synth.id, makeWav('Lead')]]);
    const midiEngineIds = new Set<string>(); // none → readMidiNotes returns null

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, wavByTrackId, midiEngineIds), {
      projectId: project.id,
      sceneId: scene.id,
      outputDir,
    });

    expect(result.success).toBe(true);
    expect(result.trackCount).toBe(1); // only the synth produced an artifact

    const sceneEntry = readManifest(outputDir).scenes[0];
    expect(sceneEntry.tracks).toHaveLength(1);
    expect(sceneEntry.tracks[0].name).toBe('Lead');
    expect(sceneEntry.tracks[0].audio).toBeTruthy();
    expect(sceneEntry.tracks[0].midi).toBeUndefined();
    expect(result.warnings.length).toBeGreaterThanOrEqual(2); // unbound audio + empty MIDI
  });

  it('returns an error for a missing scene', async () => {
    const project = seedProject(db, {});
    const result = await exportSceneToAbletonBundle(makeDeps(db, new Map(), new Set()), {
      projectId: project.id,
      sceneId: 'does-not-exist',
      outputDir: path.join(tmpRoot, `out-${uuidv4()}`),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Scene not found/);
  });

  it('gives colliding track names unique filenames across layers', async () => {
    const project = seedProject(db, { name: 'P', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'verse', display_name: 'Verse', length_bars: 4 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    // An instrument "Bass" and a synth "Bass" — same display name (→ filename
    // collision), distinct roles (the tracks table is unique on name+role).
    for (const [plugin, role] of [[INSTR, 'bass'], [SYNTH, 'lead']] as const) {
      const engineId = `eng-${plugin}-bass`;
      const t = seedTrack(db, {
        project_id: project.id,
        scene_id: scene.id,
        engine_track_id: engineId,
        display_name: 'Bass',
        plugin_id: plugin,
        role,
      });
      wavByTrackId.set(t.id, makeWav('Bass'));
      midiEngineIds.add(engineId);
    }

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, wavByTrackId, midiEngineIds), {
      projectId: project.id,
      sceneId: scene.id,
      outputDir,
    });

    expect(result.success).toBe(true);
    const tracks = readManifest(outputDir).scenes[0].tracks;
    expect(tracks).toHaveLength(2);
    expect(new Set(tracks.map((t) => t.audio)).size).toBe(2); // collision-free WAV names
    expect(new Set(tracks.map((t) => t.midi)).size).toBe(2); // collision-free MID names
    for (const t of tracks) {
      if (t.audio) expect(fs.existsSync(path.join(outputDir, t.audio))).toBe(true);
      if (t.midi) expect(fs.existsSync(path.join(outputDir, t.midi))).toBe(true);
    }
  });

  it('exports a loops-only scene as audio with no MIDI', async () => {
    const project = seedProject(db, { name: 'P', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'verse', display_name: 'Verse', length_bars: 4 });
    const loop = seedSampleTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-loop',
      display_name: 'Loop 1',
    });
    const wavByTrackId = new Map<string, string>([[loop.id, makeWav('Loop')]]);

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, wavByTrackId, new Set()), {
      projectId: project.id,
      sceneId: scene.id,
      outputDir,
    });

    expect(result.success).toBe(true);
    const tracks = readManifest(outputDir).scenes[0].tracks;
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ name: 'Loop 1', layer: 'loops' });
    expect(tracks[0].audio).toBeTruthy();
    expect(tracks[0].midi).toBeUndefined();
  });

  it('re-export wipes stale files from a previous export to the same folder', async () => {
    const project = seedProject(db, { name: 'My Set', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 8,
      bpm: '120',
      key: null,
    });
    const deps = makeDeps(db, wavByTrackId, midiEngineIds);
    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);

    await exportSceneToAbletonBundle(deps, { projectId: project.id, sceneId, outputDir });
    const orphan = path.join(outputDir, 'ORPHAN-from-old-export.txt');
    fs.writeFileSync(orphan, 'stale');

    const result = await exportSceneToAbletonBundle(deps, { projectId: project.id, sceneId, outputDir });
    expect(result.success).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false); // freshDir wiped the previous export
    expect(readManifest(outputDir).scenes[0].tracks.length).toBeGreaterThan(0); // fresh bundle intact
  });

  it('exports an empty scene as a manifest with no tracks', async () => {
    const project = seedProject(db, { name: 'P', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'empty', display_name: 'Empty', length_bars: 4 });

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, new Map(), new Set()), {
      projectId: project.id,
      sceneId: scene.id,
      outputDir,
    });

    expect(result.success).toBe(true);
    expect(result.trackCount).toBe(0);
    expect(readManifest(outputDir).scenes[0].tracks).toHaveLength(0);
  });

  it('reports per-track progress via deps.onProgress', async () => {
    const project = seedProject(db, { name: 'P', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 4,
      bpm: '120',
      key: null,
    });
    const deps = makeDeps(db, wavByTrackId, midiEngineIds);
    const progress: string[] = [];
    deps.onProgress = (stage, detail) => progress.push(`${stage}:${detail ?? ''}`);

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(deps, { projectId: project.id, sceneId, outputDir });

    expect(result.success).toBe(true);
    // 4 renderable tracks (drums/instruments/synths + loop) → 4 'rendering' ticks.
    const ticks = progress.filter((p) => p.startsWith('rendering:track'));
    expect(ticks).toHaveLength(4);
    expect(ticks[0]).toBe('rendering:track 1/4');
  });

  // --- panel-bus recipe (docs/panel-bus.md §12) ------------------------------

  function seedBusBlob(projectId: string, sceneId: string, pluginId: string, blob: unknown): void {
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
       VALUES (?, ?, ?, 'scene', ?, 'panelBus', ?, datetime('now'), datetime('now'))`
    ).run(uuidv4(), pluginId, projectId, sceneId, JSON.stringify(blob));
  }

  it('manifest carries bus recipes with bakedIntoStems:false; stems unchanged', async () => {
    const project = seedProject(db, { name: 'Bussy', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 4,
      bpm: '120',
      key: null,
    });

    seedBusBlob(project.id, sceneId, SYNTH, {
      version: 1,
      engaged: true,
      volume: -4,
      muted: false,
      soloed: true,
      fx: [{ pluginId: 'comp-id', name: 'GlueComp', enabled: true, rawState: 'abc123' }],
    });

    const deps = makeDeps(db, wavByTrackId, midiEngineIds);
    deps.readBusRecipe = async (p, s) => readBusRecipesFromDb(db, p, s);

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(deps, { projectId: project.id, sceneId, outputDir });
    expect(result.success).toBe(true);

    const sceneEntry = readManifest(outputDir).scenes[0];
    expect(sceneEntry.bus).toHaveLength(1);
    expect(sceneEntry.bus![0]).toEqual({
      layer: 'synths',
      volume: -4,
      muted: false,
      soloed: true,
      fx: [{ name: 'GlueComp', pluginId: 'comp-id', enabled: true, state: 'abc123' }],
      bakedIntoStems: false,
    });
    // Stems themselves are untouched by the recipe (same 5-track layout).
    expect(sceneEntry.tracks).toHaveLength(5);
  });

  it('omits the bus field entirely when no panel engaged a bus', async () => {
    const project = seedProject(db, { name: 'Flat', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    const sceneId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 4,
      bpm: '120',
      key: null,
    });
    const deps = makeDeps(db, wavByTrackId, midiEngineIds);
    deps.readBusRecipe = async (p, s) => readBusRecipesFromDb(db, p, s);

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    await exportSceneToAbletonBundle(deps, { projectId: project.id, sceneId, outputDir });
    expect(readManifest(outputDir).scenes[0].bus).toBeUndefined();
  });

  it('readBusRecipesFromDb maps panels to layers and skips disengaged/malformed blobs', async () => {
    const project = seedProject(db, { name: 'Reader', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'verse' });

    seedBusBlob(project.id, scene.id, DRUM, {
      version: 1, engaged: true, volume: -6, muted: true, soloed: false, fx: [],
    });
    // Disengaged blob → skipped.
    seedBusBlob(project.id, scene.id, INSTR, {
      version: 1, engaged: false, volume: 0, muted: false, soloed: false, fx: [],
    });
    // Malformed JSON → skipped, not fatal.
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
       VALUES (?, ?, ?, 'scene', ?, 'panelBus', 'not-json', datetime('now'), datetime('now'))`
    ).run(uuidv4(), SYNTH, project.id, scene.id);

    const recipes = readBusRecipesFromDb(db, project.id, scene.id);
    expect(recipes).toHaveLength(1);
    expect(recipes[0]).toMatchObject({ layer: 'drums', volume: -6, muted: true, bakedIntoStems: false });
  });

  it('readBusRecipesFromDb exports bass, ensemble, and pad panel buses under their own layers', async () => {
    const project = seedProject(db, { name: 'NewBuses', tempo: 120 });
    const scene = seedScene(db, project.id, { name: 'verse' });

    seedBusBlob(project.id, scene.id, BASS, {
      version: 1, engaged: true, volume: -3, muted: false, soloed: false, fx: [],
    });
    seedBusBlob(project.id, scene.id, ENSEMBLE, {
      version: 1, engaged: true, volume: -9, muted: false, soloed: false,
      fx: [{ pluginId: 'verb-id', name: 'Hall', enabled: true }],
    });
    seedBusBlob(project.id, scene.id, PAD, {
      version: 1, engaged: true, volume: -12, muted: false, soloed: false, fx: [],
    });

    const recipes = readBusRecipesFromDb(db, project.id, scene.id);
    const byLayer = Object.fromEntries(recipes.map((r) => [r.layer, r]));
    expect(byLayer['bass']).toMatchObject({ volume: -3, bakedIntoStems: false });
    expect(byLayer['ensemble']).toMatchObject({ volume: -9, bakedIntoStems: false });
    expect(byLayer['ensemble'].fx).toEqual([{ name: 'Hall', pluginId: 'verb-id', enabled: true }]);
    expect(byLayer['pads']).toMatchObject({ volume: -12, bakedIntoStems: false });
  });

  // --- bass / ensemble / pad generator layers --------------------------------

  it('maps bass, ensemble, and pad generator tracks to their own layers (audio + MIDI)', async () => {
    const project = seedProject(db, { name: 'NewPanels', tempo: 120 });
    const scene = seedScene(db, project.id, {
      name: 'verse',
      display_name: 'Verse',
      length_bars: 4,
    });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();

    for (const [name, plugin, role] of [
      ['Bassline', BASS, 'bass'],
      ['Ensemble Voice 1', ENSEMBLE, 'strings'],
      ['Pad Patch A', PAD, 'pads'],
    ] as const) {
      const engineId = `eng-${name}-${scene.id}`;
      const t = seedTrack(db, {
        project_id: project.id,
        scene_id: scene.id,
        engine_track_id: engineId,
        display_name: name,
        plugin_id: plugin,
        role,
        content_type: 'midi',
      });
      wavByTrackId.set(t.id, makeWav(name));
      midiEngineIds.add(engineId);
    }

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportSceneToAbletonBundle(makeDeps(db, wavByTrackId, midiEngineIds), {
      projectId: project.id,
      sceneId: scene.id,
      outputDir,
    });
    expect(result.success).toBe(true);

    const byName = Object.fromEntries(
      readManifest(outputDir).scenes[0].tracks.map((t) => [t.name, t])
    );
    expect(byName['Bassline'].layer).toBe('bass');
    expect(byName['Ensemble Voice 1'].layer).toBe('ensemble');
    expect(byName['Pad Patch A'].layer).toBe('pads');
    for (const name of ['Bassline', 'Ensemble Voice 1', 'Pad Patch A'] as const) {
      expect(byName[name].audio).toBeDefined();
      expect(byName[name].midi).toBeDefined();
      expect(byName[name].notes?.length).toBeGreaterThan(0);
    }
  });
});

describe('exportProjectToAbletonBundle', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(() => db.close());

  it('lays out one Session row per scene, with per-scene folders and project-global BPM on every scene', async () => {
    const project = seedProject(db, { name: 'Multi', tempo: 128 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 8,
      bpm: '90',
      key: 'G major',
    });
    buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Drop',
      bars: 16,
      bpm: null, // → falls back to project tempo
      key: null,
    });
    // Position the scenes deterministically (seedScene leaves position at its default).
    const scenes = db
      .prepare('SELECT id, display_name FROM loop_sections WHERE project_id = ? ORDER BY display_name')
      .all(project.id) as Array<{ id: string; display_name: string }>;
    db.prepare('UPDATE loop_sections SET position = ? WHERE id = ?').run(
      0,
      scenes.find((s) => s.display_name === 'Verse')!.id
    );
    db.prepare('UPDATE loop_sections SET position = ? WHERE id = ?').run(
      1,
      scenes.find((s) => s.display_name === 'Drop')!.id
    );

    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportProjectToAbletonBundle(makeDeps(db, wavByTrackId, midiEngineIds), {
      projectId: project.id,
      outputDir,
    });

    expect(result.success).toBe(true);
    expect(result.sceneCount).toBe(2);
    expect(result.trackCount).toBe(10); // 5 tracks × 2 scenes

    const manifest = readManifest(outputDir);
    expect(manifest.scenes.map((s) => s.name)).toEqual(['Verse', 'Drop']);
    // Project-global tempo (128) applies to BOTH scenes: Verse's stored extracted_bpm
    // (90) is overridden, and Drop (no extracted_bpm) also takes the global.
    expect(manifest.scenes[0].tempoBpm).toBe(128);
    expect(manifest.scenes[1].tempoBpm).toBe(128);
    // Per-scene folders keep the two rows' files separate.
    expect(manifest.scenes[0].tracks[0].audio!.startsWith('01-Verse/')).toBe(true);
    expect(manifest.scenes[1].tracks[0].audio!.startsWith('02-Drop/')).toBe(true);
    for (const s of manifest.scenes) {
      for (const t of s.tracks) {
        if (t.audio) expect(fs.existsSync(path.join(outputDir, t.audio))).toBe(true);
      }
    }
  });

  it('carries each scene\'s own meter: scene.json timeSignature, render params, and per-scene .mid FF 58 meta (4/4 + 6/8)', async () => {
    const project = seedProject(db, { name: 'MixedMeter', tempo: 120 });
    const wavByTrackId = new Map<string, string>();
    const midiEngineIds = new Set<string>();
    // Verse stays on the 4/4 default; Jig is a 6/8 scene (Migration 078 column).
    const verseId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Verse',
      bars: 4,
      bpm: '120',
      key: null,
    });
    const jigId = buildFullScene(db, project.id, wavByTrackId, midiEngineIds, {
      name: 'Jig',
      bars: 4,
      bpm: '120',
      key: null,
      timeSignature: '6/8',
    });
    db.prepare('UPDATE loop_sections SET position = 0 WHERE id = ?').run(verseId);
    db.prepare('UPDATE loop_sections SET position = 1 WHERE id = ?').run(jigId);

    const renderCalls: Array<{
      sceneId: string;
      params: { bpm: number; bars: number; sampleRate: number; timeSignature: string };
    }> = [];
    const outputDir = path.join(tmpRoot, `out-${uuidv4()}`);
    const result = await exportProjectToAbletonBundle(
      makeDeps(db, wavByTrackId, midiEngineIds, new Map(), renderCalls),
      { projectId: project.id, outputDir }
    );
    expect(result.success).toBe(true);

    const manifest = readManifest(outputDir);
    expect(manifest.scenes.map((s) => s.name)).toEqual(['Verse', 'Jig']);
    // Per-scene meter is the scene's own; the legacy project-level pair stays as-is.
    expect(manifest.scenes[0].timeSignature).toBe('4/4');
    expect(manifest.scenes[1].timeSignature).toBe('6/8');
    expect(manifest.scenes[0].timeSig).toEqual([4, 4]);
    expect(manifest.scenes[1].timeSig).toEqual([4, 4]);

    // The audio render for each scene received that scene's meter.
    const paramsBySceneId = new Map(renderCalls.map((c) => [c.sceneId, c.params]));
    expect(paramsBySceneId.get(verseId)?.timeSignature).toBe('4/4');
    expect(paramsBySceneId.get(jigId)?.timeSignature).toBe('6/8');

    // Every .mid in each scene folder carries that scene's FF 58 meta event.
    const expectedPayload: Record<string, number[]> = {
      '4/4': [0x04, 0x02, 0x18, 0x08], // nn=4 dd=log2(4)=2 cc=24 bb=8
      '6/8': [0x06, 0x03, 0x0c, 0x08], // nn=6 dd=log2(8)=3 cc=12 bb=8
    };
    for (const scene of manifest.scenes) {
      const midiPaths = scene.tracks.filter((t) => t.midi).map((t) => t.midi!);
      expect(midiPaths.length).toBeGreaterThan(0);
      for (const rel of midiPaths) {
        const bytes = fs.readFileSync(path.join(outputDir, rel));
        expect(findTimeSigPayload(bytes)).toEqual(expectedPayload[scene.timeSignature]);
      }
    }
  });
});
