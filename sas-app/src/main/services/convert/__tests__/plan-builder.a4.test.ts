/**
 * @jest-environment node
 *
 * S-550 slice A4 (note §2, §5 T4/T5/T6/T14/T15-in-plan): stage A's plan over a snapshot of the synthetic fixture.
 *   - the plan validates against the core's convert-plan/1 schema (the app's byte copy);
 *   - §2 rows: S1 filters, the slider law, mute and solo exactly (D-392), notes in ticks, velocity 0 → 1, panel bus
 *     membership, audio and sample tracks as $audioClip of the clones, S3 instrument + FX by v1's decision, the state
 *     source order (Edit before DB), path-valued panel data, what is reported;
 *   - §2.0: fresh ids per runId (a golden), deterministic for a fixed runId, two runIds share no id (T6), no legacy id
 *     in any byte of the plan's intents, files or report (T15 on the plan), hashes only in the report (T14, R2-N1).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import Ajv2020 from 'ajv/dist/2020';
import { buildV1Fixture, makeWav, type V1Fixture } from './helpers/generated-v1-a4';
import { audioFileHeader } from '../audio-header';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass, type ClonePassDeps } from '../clone-pass';
import { POOL_PREFIX } from '../../track-pool-service';
import { arrangementInsertIntent, collectZoneRequests, buildConvertPlan, nonDefaultHost, Report, collectCloneRequests, copyName, folderName, idOrAbsent, isAuIdentifierFilename, isCarriedExternalFilename, isVst3Filename, NOT_CARRIED_FORMAT, notesFromMidiData, POOL_TRACK_PREFIX, planFiles, sceneValue, setDataIntent, trackValue, type BuiltPlan, type EditJson, type EditJsonTrack, type Intent, type SideFile, LOOP_NOT_CARRIED, loopedClipCount, CLIP_ATTR_NOT_CARRIED, MUTED_CLIP_LEFT_OUT, clipCarry, editTrackPan, PLACEMENT_DIFFERS, VP_MULTIPLE, VP_DISABLED, PAN_LAW_NOT_CARRIED, dbPlacement, faderPositionToDb, PLACEMENT_UNCERTAIN, RATE_UNKNOWN_CHECK_BY_EAR, RATE_INFERRED, RATE_CONFLICT, matchingRates, ENGINE_RATE_CANDIDATES, panLawIsLinear } from '../plan-builder';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { canonicalJson, freshId } from '../id-remap';
import { editPluginIdentifier } from '../instrument-decision';
import { compiledFade, dbToFaderPositionF32, LANE_CURVED, LANE_DISABLED, LANE_EDITED_AFTER_PUSH, LANE_FADE_WITHOUT_PUSH_STATE, LANE_NOT_LAST, LANE_UNREADABLE, PAN_AUTOMATION_NOT_CARRIED, readVolumeLane, sceneShape } from '../volume-lanes';
import { compileAnimation } from '../../animate-compiler';
import { sliderToDb } from '../../../../shared/utils/volume-conversion';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

const RUN = '0'.repeat(32);
const PAD_STATE = Buffer.from('surge state bytes').toString('base64');
const DRUMS = '0aaaaaaa-0000-4000-8000-0000000000d7';
const KEYS = '0aaaaaaa-0000-4000-8000-0000000000e8';
let SOUNDS_DIR = '/nowhere';
const TWIN_ATTRS = { type: 'vst', name: 'Twin Delay', filename: '/Library/Audio/Plug-Ins/VST3/Twin.vst3', uniqueId: '7777abcd', uid: '', manufacturer: 'T' };
const TWIN_ID = editPluginIdentifier({ position: 0, attrs: TWIN_ATTRS }) as string;
const SHA = 'a'.repeat(64);
let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;

const vital = (position: number): EditJson['tracks'][number]['plugins'][number] => ({
  position,
  attrs: { type: 'vst', name: 'Vital', filename: '/Library/Audio/Plug-Ins/VST3/Vital.vst3', uniqueId: '6e1cebf4', uid: '1', manufacturer: 'Vital Audio', enabled: '1', dry: '0', wet: '1' },
  state: { text: '12.VITALSTATE' },
  curves: [],
});

function edit(): EditJson {
  return {
    schema: 'edit-json/1',
    tracks: [
      {
        index: 0,
        parent: null,
        element: 'TRACK',
        attrs: { sasTrackId: fx.ids.midiTrack, name: 'Bass' },
        plugins: [
          vital(0),
          { position: 1, attrs: { type: 'level' }, state: null, curves: [] },
          { position: 2, attrs: { type: 'vst', name: 'CHOWTapeModel', filename: '/Library/Audio/Plug-Ins/VST3/CHOWTapeModel.vst3', uniqueId: 'abc', uid: '', manufacturer: 'chowdsp', enabled: '0', dry: '0.2', wet: '0.8', id: 'x1' }, state: null, curves: [] },
          { position: 3, attrs: { type: 'reverb' }, state: null, curves: [] },
          { position: 4, attrs: { type: 'volume' }, state: null, curves: [{ attrs: { paramID: 'volume' }, points: [{ attrs: { t: '0', v: '0.5' } }] }] },
          { position: 5, attrs: { type: 'vst', name: 'AUDelay', filename: 'AudioUnit:Effects/aufx,dely,appl', uniqueId: '0', uid: '0', manufacturer: 'Apple', enabled: '1' }, state: null, curves: [] },
        ],
      },
    ],
  } as unknown as EditJson;
}

/** S-558 + red team: the Edit with Drums (a reverb ahead of the sampler, a keyed compressor, a pitch shifter, a ducker;
 * the freeze left every flag off in the Edit), the frozen Pad (a reverb the Edit says is off), Loop (an audio track with
 * a VST3 and a delay, the delay automated), and Keys (a stale sampler behind its DB VST). */
function editWithDrums(): EditJson {
  const e = editWithBus();
  const t = (index: number, id: string, name: string, plugins: unknown[]): unknown => ({ index, parent: null, element: 'TRACK', attrs: { name, sasTrackId: id }, plugins });
  (e.tracks as unknown[]).push(
    t(2, DRUMS, 'Drums', [
      { position: 0, attrs: { type: 'reverb', name: 'Reverb', enabled: '0' }, state: null, curves: [] },
      {
        position: 1,
        attrs: { type: 'sampler', name: 'Sampler', enabled: '0' },
        state: null,
        curves: [],
        other: [
          { name: 'SOUND', attrs: { name: 'Snare', source: `${SOUNDS_DIR}/snare.wav`, keyNote: '38', minNote: '38', maxNote: '38', openEnded: '1' } },
          { name: 'SOUND', attrs: { name: 'Kick', source: `${SOUNDS_DIR}/kick.wav`, keyNote: '36', minNote: '36', maxNote: '36', openEnded: '0', gainDb: '0', pan: '0.0' } },
          { name: 'SOUND', attrs: { name: 'Kick Low', source: `${SOUNDS_DIR}/kick.wav`, keyNote: '35', minNote: '35', maxNote: '35' } },
          { name: 'SOUND', attrs: { name: 'Kick Overlap', source: `${SOUNDS_DIR}/hat.wav`, keyNote: '36', minNote: '36', maxNote: '37' } },
          { name: 'SOUND', attrs: { name: 'Loud Hat', source: `${SOUNDS_DIR}/hat.wav`, keyNote: '42', minNote: '42', maxNote: '42', gainDb: '-3' } },
          { name: 'SOUND', attrs: { name: 'Backwards', source: `${SOUNDS_DIR}/hat.wav`, keyNote: '50', minNote: '60', maxNote: '50' } },
          { name: 'SOUND', attrs: { name: 'Gone', source: `${SOUNDS_DIR}/missing.wav`, keyNote: '70', minNote: '70', maxNote: '70' } },
          { name: 'SOUND', attrs: { name: 'Relative', source: 'sounds/x.wav', keyNote: '71', minNote: '71', maxNote: '71' } },
          { name: 'SOUND', attrs: { name: 'Huge', source: `${SOUNDS_DIR}/hat.wav`, keyNote: '300', minNote: '200', maxNote: '400' } },
          { name: 'MIDIPATTERN', attrs: {} },
        ],
      },
      { position: 2, attrs: { type: 'compressor', name: 'Compressor', threshold: '0.3', ratio: '0.8', sidechainTrigger: '1', enabled: '1' }, state: null, curves: [] },
      { position: 3, attrs: { type: 'pitchShifter', name: 'Pitch Shifter', enabled: '0' }, state: null, curves: [] },
      { position: 4, attrs: { type: 'sasDucker', name: 'Ducker', enabled: '1' }, state: null, curves: [] },
      { position: 5, attrs: { type: 'volume' }, state: null, curves: [] },
    ]),
    t(3, fx.ids.padTrack, 'Pad', [
      { position: 1, attrs: { type: 'reverb', name: 'Reverb', enabled: '0' }, state: null, curves: [] },
      { position: 2, attrs: { ...TWIN_ATTRS, enabled: '0' }, state: { text: '1.EDIT1' }, curves: [] },
      { position: 3, attrs: { ...TWIN_ATTRS, enabled: '0' }, state: { text: '1.EDIT2' }, curves: [] },
    ]),
    t(4, fx.ids.audioTrack, 'Loop', [
      { position: 0, attrs: { type: 'vst', name: 'Loop Saturator', filename: '/Library/Audio/Plug-Ins/VST3/Sat.vst3', uniqueId: 'aa11', uid: '', manufacturer: 'X', enabled: '1' }, state: { text: '3.SAT' }, curves: [] },
      { position: 1, attrs: { type: 'delay', name: 'Delay', length: '250', enabled: '1' }, state: null, curves: [{ attrs: { paramID: 'mix' }, points: [] }, { attrs: { paramID: 'feedback' }, points: [] }] },
      { position: 2, attrs: { type: 'volume' }, state: null, curves: [{ attrs: { paramID: 'volume' }, points: [] }] },
    ]),
    t(5, KEYS, 'Keys', [
      { position: 0, attrs: { type: 'sampler', name: 'Sampler', enabled: '1' }, state: null, curves: [] },
      { position: 1, attrs: { type: 'reverb', enabled: '1' }, state: null, curves: [] },
    ])
  );
  return e;
}

/** S-557: the Edit copy with the Bass panel bus folder (sasPanelBusId = the app's bus id) and its chain. */
function editWithBus(): EditJson {
  const e = edit();
  (e.tracks as unknown[]).push({
    index: 1,
    parent: null,
    element: 'FOLDERTRACK',
    attrs: { name: 'Bass bus', sasPanelBusId: `bus:sas-bass-plugin:${fx.ids.sceneA}`, sasPanelGeneratorType: 'sas-bass-plugin' },
    plugins: [
      { position: 0, attrs: { type: 'vst', id: 'p1', name: 'Bus Verb', filename: '/Library/Audio/Plug-Ins/VST3/Raum.vst3', uniqueId: '1111aaaa', uid: '0', manufacturer: 'Native Instruments', enabled: '1' }, state: { text: '9.EDITSTATE' }, curves: [] },
      { position: 1, attrs: { type: 'compressor', name: 'Comp', enabled: '1' }, state: null, curves: [] },
      { position: 2, attrs: { type: 'vst', id: 'p2', name: 'Bus Comp', filename: '/Library/Audio/Plug-Ins/VST3/KNOCK.vst3', uniqueId: '2222bbbb', uid: '', manufacturer: 'DECAP', enabled: '1' }, state: { text: '9.EDITCOMP' }, curves: [] },
      { position: 3, attrs: { type: 'vst', id: 'p3', name: 'AU Echo', filename: 'AudioUnit:Effects/aufx,echo,appl', uniqueId: '0', uid: '0', manufacturer: 'Apple', enabled: '1' }, state: null, curves: [] },
      { position: 4, attrs: { type: 'vst', id: 'p4', name: 'Edit Only Rift', filename: '/Library/Audio/Plug-Ins/VST3/Rift.vst3', uniqueId: '3333cccc', uid: '', manufacturer: 'Minimal Audio', enabled: '0' }, state: { text: '9.RIFT' }, curves: [] },
      { position: 5, attrs: { type: 'volume' }, state: null, curves: [] },
      { position: 6, attrs: { type: 'level' }, state: null, curves: [] },
    ],
  });
  return e;
}

const view = { instrumentIds: new Set([`VST3-Vital-${'x'}`]), instrumentNames: new Set(['Vital']) };

function build(runId = RUN, editJson: EditJson = edit()): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId,
    snapshotSha: SHA,
    takenAt: '2026-11-11T00:00:00.000Z',
    edit: editJson,
    clones: new Map(clones.map((c) => [c.key, c])),
    instrumentView: view,
    protectedRoots: [fx.userData, path.dirname(fx.media.kick)],
    fileHeader: (rel: string) => audioFileHeader(path.join(scratch, 'run', rel)),
  });
}

// These paths belong to generated WAV fixtures. Everything else still has unknown flags.
function syntheticCloneDeps(files: readonly string[]): ClonePassDeps {
  const known = new Set(files.map(file => fs.realpathSync(file)));
  return { flagsOf: async paths => new Map(paths.map(file => [file, known.has(file) ? 0 : null])) };
}

beforeAll(async () => {
  fx = await buildV1Fixture('s550-a4');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's550-a4-')));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  // a frozen pool track and a performance clone scene, to see S1's filters
  c.prepare(`INSERT INTO loop_sections (id, project_id, name, position, length_bars, is_performance_clone) VALUES ('0aaaaaaa-0000-4000-8000-000000000001', ?, 'Clone', 9, 4, 1)`).run(fx.projectId);
  c.prepare(`INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, binding_status) VALUES ('0aaaaaaa-0000-4000-8000-000000000002', ?, NULL, 0, 'Pool', 'bound')`).run(fx.projectId);
  c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('pd-bus', 'sas-bass-plugin', ?, 'scene', ?, 'panelBus', ?)`).run(fx.projectId, fx.ids.sceneA, JSON.stringify({ volume: -3, muted: false, soloed: true, fx: [
    { pluginId: 'p1', name: 'Bus Verb', enabled: true, rawState: 'AAAA', host: { dry: 0.25, wet: 0.75 } },
    { pluginId: 'p2', name: 'Bus Comp', enabled: false, rawState: 'QkJCQg==', host: { dry: 0, wet: 1 } },
    { pluginId: 'p9', name: 'Ghost Delay', enabled: true, rawState: 'AAAA' },
  ] }));
  c.prepare(`UPDATE tracks SET preset_state = 'DBSTATE' WHERE id = ?`).run(fx.ids.midiTrack);
  // S-558: a drum-sampler track (v1's DB marker) whose Edit holds the built-in sampler and a compressor
  c.prepare(`INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, instrument_plugin_id) VALUES (?, ?, ?, 5, 'Drums', 'drums', '[]', 0.7, 'bound', 'sas.drum-sampler')`).run(DRUMS, fx.projectId, fx.ids.sceneA);
  // B1: the Drums freeze has no snapshot (before 086): chain_state_json owns its bypass flags
  c.prepare(`INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, is_active, created_at, chain_state_json) VALUES ('fz2', ?, ?, ?, 'synth', 'h2', '/y.wav', 1, '2026-11-11', ?)`).run(
    fx.projectId, fx.ids.sceneA, DRUMS,
    JSON.stringify({ version: 1, components: {}, chain: [
      { index: 0, pluginId: 'r', name: 'Reverb', enabled: true },
      { index: 1, pluginId: 's', name: 'Sampler', enabled: true },
      { index: 2, pluginId: 'c', name: 'Compressor', enabled: false },
      { index: 3, pluginId: 'p', name: 'Pitch Shifter', enabled: true },
    ] })
  );
  // S5: a track whose DB instrument is a VST (not a sampler marker), with a stale sampler left in its Edit
  c.prepare(`INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, instrument_plugin_id) VALUES (?, ?, ?, 6, 'Keys', 'keys', '[]', 0.7, 'bound', 'VST3-Diva-1-2')`).run(KEYS, fx.projectId, fx.ids.sceneA);
  // S-538: the Pad's DB state is v1's raw wrapper (the instrument-state-capture shape)
  c.prepare(`UPDATE tracks SET preset_state = ? WHERE id = ?`).run(JSON.stringify({ pluginState: PAD_STATE, stateType: 'raw', synth: { category: 'custom', name: 'Surge XT' }, version: 1, updated_at: 'x' }), fx.ids.padTrack);
  // round 3: the fixture arrangement gets a placement on Verse (lanes for Bass and the deleted track), a placement on
  // the performance clone (not carried), lyrics and a mute-split marker in arrangement scope, notes, a clean panel
  // value naming a track, and a scene contract prompt.
  const A = fx.ids.arrangement;
  c.prepare(`INSERT INTO arrangement_variants (arrangement_id, id, project_id, scene_id, name, length_bars, new_layers, in_library) VALUES (?, 'v00001', ?, ?, NULL, 8, 'on', 0)`).run(A, fx.projectId, fx.ids.sceneA);
  c.prepare(`INSERT INTO arrangement_variants (arrangement_id, id, project_id, scene_id, name, length_bars, new_layers, in_library) VALUES (?, 'v00002', ?, '0aaaaaaa-0000-4000-8000-000000000001', NULL, 4, 'on', 0)`).run(A, fx.projectId);
  c.prepare(`INSERT INTO arrangement_instances (arrangement_id, id, project_id, order_key, variant_id) VALUES (?, 'i00001', ?, 'a0', 'v00001')`).run(A, fx.projectId);
  c.prepare(`INSERT INTO arrangement_instances (arrangement_id, id, project_id, order_key, variant_id) VALUES (?, 'i00002', ?, 'a1', 'v00002')`).run(A, fx.projectId);
  c.prepare(`INSERT INTO arrangement_variant_layers (arrangement_id, variant_id, project_id, track_id, play) VALUES (?, 'v00001', ?, ?, 'on')`).run(A, fx.projectId, fx.ids.midiTrack);
  c.prepare(`INSERT INTO arrangement_variant_layers (arrangement_id, variant_id, project_id, track_id, play) VALUES (?, 'v00001', ?, ?, 'off')`).run(A, fx.projectId, fx.ids.deletedTrack);
  const pd = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  pd.run('pd-lyrics', 'sas:lyrics', fx.projectId, 'arrangement', A, 'song', JSON.stringify({ version: 1, arrangementId: A, sections: { i00001: { sceneId: fx.ids.sceneA, voiceTrackDbId: fx.ids.midiTrack, lines: ['la'], writtenAt: 1 } }, spare: [] }));
  pd.run('pd-split', 'sas:arranger', fx.projectId, 'arrangement', A, 'compose-mute-split', JSON.stringify({ at: 'x', why: 'created', mutedTrackIds: [fx.ids.padTrack] }));
  pd.run('pd-clean', 'sas-drum-plugin', fx.projectId, 'project', '', 'kit', JSON.stringify({ pattern: [1, 0, 1, 0], voice: fx.ids.midiTrack, gain: 0.5 }));
  // S-539: a track FX blob (project scope: its key names the Bass track) with one non-default and one default host
  pd.run('pd-fx', 'sas.track-fx', fx.projectId, 'project', '', `track:${fx.ids.midiTrack}:externalFx`, JSON.stringify({ version: 1, fx: [
    { pluginId: 'x1', name: 'CHOWTapeModel', enabled: false, rawState: 'AAAA', host: { dry: 0.2, wet: 0.8 } },
    { pluginId: 'x2', identifier: 'VST3-Clean EQ-1a2b3c4d-5e6f7a8b', name: 'Clean EQ', enabled: false, rawState: 'QUFBQQ==', host: { dry: 0, wet: 1 } },
  ] }));
  // S4: a sample track's FX blob: its owner is the sample track's name
  pd.run('pd-fx-kick', 'sas.track-fx', fx.projectId, 'project', '', `track:${fx.ids.sampleTrack}:externalFx`, JSON.stringify({ version: 1, fx: [{ pluginId: 'k1', name: 'Kick Clip', enabled: true, rawState: 'AAAA', host: { dry: 0.1, wet: 0.9 } }] }));
  // S-539: a freeze snapshot of the Pad whose instrument holds a non-default Dry/Wet
  c.prepare(`INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, is_active, created_at, snapshot_json) VALUES ('fz1', ?, ?, ?, 'synth', 'h', '/x.wav', 1, '2026-11-11', ?)`).run(
    fx.projectId, fx.ids.sceneB, fx.ids.padTrack,
    JSON.stringify({ version: 1, capturedAt: 'x', origin: 'freeze', mix: null, mixIntent: null, chain: [
      { index: 0, pluginId: 'i0', name: 'Surge XT', type: 'vst3', enabled: true, utility: false, stateFormat: 'none', host: { dry: 0.5, wet: 0.5 } },
      { index: 1, pluginId: 'i9', name: 'Reverb', type: 'reverb', enabled: true, utility: false, stateFormat: 'valuetree' },
      { index: 2, pluginId: 't1', name: 'Twin Delay', type: 'vst3', identifier: TWIN_ID, enabled: true, utility: false, stateFormat: 'raw', state: 'QUFB' },
      { index: 3, pluginId: 't2', name: 'Twin Delay', type: 'vst3', identifier: TWIN_ID, enabled: false, utility: false, stateFormat: 'raw', state: 'QkJC' },
      { index: 1, pluginId: 'i1', name: 'Volume & Pan', type: 'volume', enabled: true, utility: true, stateFormat: 'valuetree', host: { dry: 1, wet: 0 } },
    ] })
  );
  c.prepare(`INSERT INTO project_notes (project_id, body, updated_at) VALUES (?, 'Notes for the copy.\n', '2026-11-11')`).run(fx.projectId);
  c.prepare(`UPDATE loop_sections SET contract_prompt = 'dark and slow' WHERE id = ?`).run(fx.ids.sceneB);
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId), path.join(scratch, 'run'), syntheticCloneDeps(fx.mediaFiles));
  // S-559: the Drums sampler's sound files (synthetic, outside the userData): copied by the same read-only clone pass
  fs.mkdirSync(path.join(scratch, 'sounds'));
  SOUNDS_DIR = path.join(scratch, 'sounds');
  const sounds = ['kick.wav', 'snare.wav', 'hat.wav', 'empty.wav'].map(name => path.join(SOUNDS_DIR, name));
  for (const file of sounds) fs.writeFileSync(file, path.basename(file) === 'empty.wav' ? '' : makeWav(64, path.basename(file).length));
  clones.push(...(await clonePass(collectZoneRequests(editWithDrums()), path.join(scratch, 'run'), syntheticCloneDeps(sounds), 'z')));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('keeps a generated source with unknown flags away from the open/copy boundary', async () => {
  const unknown = path.join(scratch, 'unknown-flags.wav');
  fs.writeFileSync(unknown, makeWav(64, 0));
  const run = path.join(scratch, 'run-unknown-flags');
  const copy = jest.spyOn(fs.promises, 'copyFile');
  try {
    const outcomes = await clonePass([
      { key: 'unknown', source: unknown },
      { key: 'known', source: fx.media.kick },
    ], run, syntheticCloneDeps([fx.media.kick]));

    expect(outcomes[0]).toMatchObject({
      key: 'unknown', status: 'error', error: 'its flags could not be read (not opened)',
    });
    expect(outcomes[1]).toMatchObject({ key: 'known', status: 'cloned' });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith(fx.media.kick, expect.any(String), expect.any(Number));
  } finally {
    copy.mockRestore();
  }
});

const byCommand = (p: BuiltPlan, c: string): Intent[] => p.plan.intents.filter((i) => i.command === c);
const trackInsert = (p: BuiltPlan, name: string): Record<string, unknown> => {
  const it = byCommand(p, 'track.insert').find((i) => (i.params.track as { name: string }).name === name);
  if (!it) throw new Error(`no track ${name}`);
  return it.params;
};

describe('the plan validates against the core schema (the app copy)', () => {
  itConverts('convert-plan/1', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const validate = ajv.compile(planSchema);
    const p = build();
    expect(validate(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    const filesSchema = ajv.compile({ ...(planSchema as { $defs: Record<string, unknown> }).$defs.files as object, $defs: (planSchema as { $defs: Record<string, unknown> }).$defs });
    expect(filesSchema({ files: p.files })).toBe(true);
  });
});

describe('§2 rows', () => {
  it('S1: deleted, pool and performance-clone rows are not carried, and are counted', () => {
    const p = build();
    const names = byCommand(p, 'track.insert').map((i) => (i.params.track as { name: string }).name).sort();
    expect(names).toEqual(['Bass', 'Drums', 'Keys', 'Kick', 'Loop', 'Pad']);
    expect(byCommand(p, 'scene.insert').map((i) => (i.params.scene as { name: string }).name)).toEqual(['Verse', 'Chorus']);
    const nc = Object.fromEntries(p.report.notCarried.map((n) => [n.what, n.count]));
    expect(nc['deleted or orphaned rows (not carried)']).toBe(1);
    expect(nc['tracks in the track pool (no scene)']).toBe(1);
    expect(nc['performance copies of scenes (deck clones)']).toBe(1);
  });

  it('tempo; the slider law; mute and solo exactly (D-392); pan', () => {
    const p = build();
    expect(byCommand(p, 'project.setTempo')).toEqual([{ command: 'project.setTempo', params: { bpm: 112 } }]);
    const bass = trackInsert(p, 'Bass').track as Record<string, unknown>;
    expect(bass).toMatchObject({ kind: 'midi', levelDb: sliderToDb(0.8), pan: -0.25, muted: false, soloed: true, role: 'basses' });
    expect(trackInsert(p, 'Pad').track).toMatchObject({ muted: true, soloed: false });
  });

  it('notes in ticks (48,000 a quarter), sorted; velocity 0 → 1 and counted', () => {
    expect(notesFromMidiData(JSON.stringify([{ pitch: 38, velocity: 0, startTime: 1, duration: 0.25 }, { pitch: 36, velocity: 100, startTime: 0, duration: 0.5 }])).notes).toEqual([
      { start: 0, dur: 24000, pitch: 36, vel: 100 },
      { start: 48000, dur: 12000, pitch: 38, vel: 1 },
    ]);
    const p = build();
    expect(p.report.different.find((d) => d.what.startsWith('MIDI notes with velocity 0'))?.count).toBe(2);
  });

  it('a panel bus with its level, solo; the owning track sits on it; app.owner', () => {
    const p = build();
    const [bus] = byCommand(p, 'bus.insert');
    expect(bus?.params.bus).toMatchObject({ generatorType: 'sas-bass-plugin', levelDb: -3, muted: false, soloed: true, chain: [] });
    expect((trackInsert(p, 'Bass').track as { busId: string }).busId).toBe((bus?.params.bus as { id: string }).id);
    const owner = byCommand(p, 'meta.patch').find((m) => (m.params.set as Record<string, unknown>)['app.owner'] === 'sas-bass-plugin');
    expect(owner).toBeDefined();
  });

  it('S3: the Edit\'s instrument (with its Edit state, before the DB) then external FX in order; built-ins and automation reported', () => {
    const p = build();
    const chain = (trackInsert(p, 'Bass').track as { chain: Array<{ $external: Record<string, unknown> }> }).chain;
    // S-558: the Edit's reverb (position 3) is now carried as the core's built-in, in chain order
    expect(chain.map((c) => (c.$external ? (c.$external.legacy as { name: string }).name : (c as unknown as { builtin: string }).builtin))).toEqual(['Vital', 'CHOWTapeModel', 'reverb', 'AUDelay', undefined]); // S-569 AU9: the AU is carried; then the FX blob's Clean EQ rebuild (by identifier)
    expect(chain).toHaveLength(5);
    expect(chain[0]?.$external).toMatchObject({ enabled: true, state: { encoding: 'juce-memoryblock' } });
    expect(chain[1]?.$external).toMatchObject({ enabled: false, state: null });
    const blob = p.blobs.get((chain[0]?.$external.state as { blob: string }).blob);
    expect(blob?.toString()).toBe('12.VITALSTATE');
    expect(p.report.slotSources.edit).toBe(1);
    const nc = p.report.notCarried.map((n) => n.what);
    expect(nc.some((n) => n.startsWith('built-in effects of the older project format'))).toBe(false);
    // S-627: the fader's volume lane is carried now (the user's here: no Animate record), never reported
    expect(nc.some((n) => n.startsWith('volume automation'))).toBe(false);
    expect((trackInsert(p, 'Bass').track as { volumeAutomation?: unknown }).volumeAutomation).toEqual({ $faderCurve: [[0, 0.5]] });
  });

  it('a track with no Edit plugin and no instrument id gets the default Surge XT (S-332), state from the DB', () => {
    const p = build();
    const pad = (trackInsert(p, 'Pad').track as { chain: Array<{ $external: { legacy: { name: string } } }> }).chain;
    expect(pad.map((c) => c.$external.legacy.name)).toEqual(['Surge XT']);
  });

  it('audio and sample tracks are ONE $audioClip of the cloned file, played once per scene loop like v1 (S14, S-615: never tiled); v1\'s signed offset carried (S-620 r2)', () => {
    const p = build();
    const loop = trackInsert(p, 'Loop').track as { audioClips: Array<{ $audioClip: Record<string, unknown> }>; chain: unknown[] };
    expect(loop.chain).toEqual([]);
    expect(loop.audioClips).toHaveLength(1);
    expect(loop.audioClips[0]?.$audioClip).toMatchObject({ offsetFrames: 480, lengthFrames: null, tileToScene: false, startFrames: 0, gainDb: 0 }); // offset_samples -480: a head skip (A3), not a position
    // Every audio clip of the plan (audio AND sample tracks): no tiling anywhere.
    const all = p.plan.intents.flatMap((i) => ((i.params as { track?: { audioClips?: Array<{ $audioClip: { tileToScene: boolean } }> } }).track?.audioClips ?? []));
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((a) => a.$audioClip.tileToScene === false)).toBe(true);
    const file = loop.audioClips[0]?.$audioClip.file as string;
    expect(p.files[file]).toMatch(/^files\/f\d+\.wav$/);
    expect(Object.keys(p.files).length).toBe(2); // the loop and the kick; the panel data path is not an audio clip
  });

  it('S-615: a looped v1 audio clip is reported (plays once), never refused: autoTempo, a loop range, longer than its file', () => {
    const withClips = (clips: Array<Record<string, string>>, wave: Array<Record<string, string>> = []): EditJson => {
      const e = editWithDrums(); // the Edit with the Loop audio track
      const loop = (e.tracks as EditJsonTrack[]).find((t) => t.attrs.name === 'Loop') as EditJsonTrack;
      loop.audioClips = clips.map((attrs) => ({ attrs }));
      loop.other = wave.map((attrs) => ({ name: 'WAVECLIP', attrs }));
      return e;
    };
    const plain = { name: 'a', start: '0.0', length: '2.0', offset: '0.0', autoTempo: '0', sync: '0' };
    const count = (p: BuiltPlan): number | undefined => p.report.different.find((d) => d.what === LOOP_NOT_CARRIED)?.count;
    const run = (e: EditJson, secs: number | null): BuiltPlan =>
      buildConvertPlan({ store, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)], fileHeader: () => (secs === null ? null : { rate: 1000, frames: secs * 1000 }) });
    expect(count(run(withClips([plain]), 2.0))).toBeUndefined();
    const p = run(withClips([{ ...plain, autoTempo: '1' }, { ...plain, loopStartBeats: '0.0', loopLengthBeats: '8.0' }, { ...plain, length: '4.0' }, plain], [{ ...plain, loopLength: '1.5' }]), 2.0);
    expect(count(p)).toBe(4);
    expect(p.report.different.find((d) => d.what === LOOP_NOT_CARRIED)?.detail).toBe('Loop');
    expect(p.report.notCarried.some((n) => /loop/i.test(n.what))).toBe(false); // a difference, not a loss (D-403)
    expect((trackInsert(p, 'Loop').track as { audioClips: unknown[] }).audioClips).toHaveLength(1); // still carried, once
    // the file's length unknown: only the attributes count; an offset counts against the file
    expect(count(run(withClips([{ ...plain, length: '4.0' }]), null))).toBeUndefined();
    expect(count(run(withClips([{ ...plain, offset: '1.0' }]), 2.0))).toBe(1);
    expect(count(run(withClips([{ ...plain, length: '2.0005' }]), 2.0))).toBeUndefined(); // header rounding
    expect(loopedClipCount(undefined, 1)).toBe(0);
  });

  itConverts('S-620: the v1 clip\'s gain, a shorter length and its Edit pan are carried; mute leaves the clip out; audible attributes the core lacks are reported', () => {
    const withLoop = (clip: Record<string, string>, volumePan?: string, vpEnabled = '1'): EditJson => {
      const e = editWithDrums();
      const loop = (e.tracks as EditJsonTrack[]).find((t) => t.attrs.name === 'Loop') as EditJsonTrack;
      loop.audioClips = [{ attrs: clip }];
      loop.plugins = loop.plugins.map((p) => (p.attrs.type === 'volume' ? { ...p, attrs: { ...p.attrs, enabled: vpEnabled, ...(volumePan !== undefined ? { pan: volumePan, volume: '0.74' } : {}) } } : p));
      return e;
    };
    const build2 = (e: EditJson, header: { rate: number; frames: number } | null): BuiltPlan =>
      buildConvertPlan({ store, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)], fileHeader: () => header });
    const plain = { name: 'a', start: '0.0', length: '2.0', offset: '0.0', autoTempo: '0', pan: '0.0' };
    const loopOf = (p: BuiltPlan): { pan: number; audioClips: Array<{ $audioClip: Record<string, unknown> }> } => trackInsert(p, 'Loop').track as { pan: number; audioClips: Array<{ $audioClip: Record<string, unknown> }> };
    const hdr = { rate: 48000, frames: 96000 }; // a 2 s file
    // gain and pan carried; the whole file stays lengthFrames null; the Edit's clip (offset 0) wins over the DB's -480
    let p = build2(withLoop({ ...plain, gain: '5.184659481048584' }, '0.38'), hdr);
    expect(loopOf(p).audioClips[0]?.$audioClip).toMatchObject({ gainDb: 5.184659481048584, startFrames: 0, offsetFrames: 0, lengthFrames: null, tileToScene: false });
    expect(p.report.different.find((d) => d.what === PLACEMENT_DIFFERS)?.detail).toBe('Loop (DB offset_samples -480; Edit start 0 s, offset 0 s)');
    expect(loopOf(p).pan).toBe(0.38);
    expect(p.report.notCarried.filter((n) => n.what === CLIP_ATTR_NOT_CARRIED)).toEqual([]);
    expect(new Ajv2020({ strict: false, allErrors: true }).compile(planSchema)(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    // a disabled Volume & Pan plays no pan; a clip shorter than its file carries its length in frames
    p = build2(withLoop({ ...plain, length: '1.5' }, '-0.5', '0'), hdr);
    expect(loopOf(p).pan).toBe(0);
    expect(loopOf(p).audioClips[0]?.$audioClip.lengthFrames).toBe(72000);
    // no header: the length cannot be put in frames, so the rest of the file (as before)
    expect(loopOf(build2(withLoop({ ...plain, length: '1.5' }), null)).audioClips[0]?.$audioClip.lengthFrames).toBeNull();
    // a muted v1 clip is silent: left out, the track carried
    p = build2(withLoop({ ...plain, mute: '1' }), hdr);
    expect(loopOf(p).audioClips).toEqual([]);
    expect(p.report.different.find((d) => d.what === MUTED_CLIP_LEFT_OUT)?.count).toBe(1);
    // audible attributes the core's clip has no field for: reported, the clip still carried
    p = build2(withLoop({ ...plain, pan: '0.25', fadeIn: '0.1', fadeOut: '0.2', isReversed: '1', speed: '2.0', pitchChange: '3', transpose: '-2', autoCrossfade: '1', channels: 'L' }), hdr);
    const nc = p.report.notCarried.find((n) => n.what === CLIP_ATTR_NOT_CARRIED);
    expect(nc?.count).toBe(9);
    expect(nc?.detail).toContain('Loop: pan=0.25');
    expect(loopOf(p).audioClips).toHaveLength(1);
  });

  it('S-620 r2 (A3-A6): placement from the Edit (DB agreeing: no report); the LAST Volume & Pan; switched off = 0 dB centre; pan law; MIDI tracks too', () => {
    const withLoop = (clip: Record<string, string> | null, vps: Array<Record<string, string>>): EditJson => {
      const e = editWithDrums();
      const loop = (e.tracks as EditJsonTrack[]).find((t) => t.attrs.name === 'Loop') as EditJsonTrack;
      loop.audioClips = clip ? [{ attrs: clip }] : [];
      loop.plugins = [...loop.plugins.filter((p) => p.attrs.type !== 'volume'), ...vps.map((attrs, i) => ({ position: 10 + i, attrs: { type: 'volume', ...attrs }, state: null, curves: [] }))] as EditJsonTrack['plugins'];
      return e;
    };
    const run = (e: EditJson): BuiltPlan =>
      buildConvertPlan({ store, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)], fileHeader: () => ({ rate: 48000, frames: 4800 }) });
    const loop = (p: BuiltPlan): { levelDb: number; pan: number; audioClips: Array<{ $audioClip: Record<string, unknown> }> } => trackInsert(p, 'Loop').track as { levelDb: number; pan: number; audioClips: Array<{ $audioClip: Record<string, unknown> }> };
    const diff = (p: BuiltPlan, w: string): number | undefined => p.report.different.find((d) => d.what === w)?.count;
    // the Edit's clip agrees with the DB's -480 (0.01 s head skip at 48 kHz): carried from the Edit, nothing reported
    let p = run(withLoop({ start: '0.0', offset: '0.01', length: '0.09' }, [{ enabled: '1', volume: '0.7408', pan: '0.2' }]));
    expect(loop(p).audioClips[0]?.$audioClip).toMatchObject({ startFrames: 0, offsetFrames: 480 });
    expect(diff(p, PLACEMENT_DIFFERS)).toBeUndefined();
    expect(loop(p)).toMatchObject({ levelDb: sliderToDb(0.6), pan: 0.2 });
    // an Edit start (a position) the DB does not have: the Edit's carried, the disagreement reported
    p = run(withLoop({ start: '0.5', offset: '0.0' }, []));
    expect(loop(p).audioClips[0]?.$audioClip).toMatchObject({ startFrames: 24000, offsetFrames: 0 });
    expect(diff(p, PLACEMENT_DIFFERS)).toBe(1);
    // two Volume & Pans: the last one's pan; reported
    p = run(withLoop(null, [{ enabled: '1', pan: '0.9' }, { enabled: '1', pan: '-0.4' }]));
    expect(loop(p).pan).toBe(-0.4);
    expect(diff(p, VP_MULTIPLE)).toBe(1);
    // the last switched off: 0 dB and centre, not the DB's level; reported
    p = run(withLoop(null, [{ enabled: '1', pan: '0.9' }, { enabled: '0', pan: '-0.4', volume: '0.5' }]));
    expect(loop(p)).toMatchObject({ levelDb: 0, pan: 0 });
    expect(diff(p, VP_DISABLED)).toBe(1);
    // a pan law other than linear (absent or 0): not carried
    p = run(withLoop(null, [{ enabled: '1', pan: '0.3', panLaw: '2' }]));
    expect(p.report.notCarried.find((n) => n.what === PAN_LAW_NOT_CARRIED)?.detail).toBe('Loop: panLaw=2');
    expect(run(withLoop(null, [{ enabled: '1', pan: '0.3', panLaw: '0' }])).report.notCarried.some((n) => n.what === PAN_LAW_NOT_CARRIED)).toBe(false);
    expect(run(withLoop(null, [{ enabled: '1', pan: '0.3', panLaw: '-1' }])).report.notCarried.some((n) => n.what === PAN_LAW_NOT_CARRIED)).toBe(false); // PanLawDefault plays linear
    // a MIDI track's switched-off Volume & Pan: 0 dB and centre too (the DB says 0.8 / -0.25)
    const e = edit();
    const bass = (e.tracks as EditJsonTrack[]).find((t) => t.attrs.name === 'Bass') as EditJsonTrack;
    bass.plugins = [...bass.plugins, { position: 9, attrs: { type: 'volume', enabled: '0' }, state: null, curves: [] }] as EditJsonTrack['plugins'];
    p = build(RUN, e);
    expect(trackInsert(p, 'Bass').track).toMatchObject({ levelDb: 0, pan: 0 });
    expect(p.report.different.find((d) => d.what === VP_DISABLED)?.detail).toBe('Bass');
  });

  it('S-620 r4: a DB-only offset with no cue rate and no inferable rate is carried at 48 kHz, loudly (both positions; the project flagged)', () => {
    const p = build(RUN, editWithDrums()); // the Edit's Loop track holds no clip: DB only (-480, no cue rate)
    expect((trackInsert(p, 'Loop').track as { audioClips: Array<{ $audioClip: Record<string, unknown> }> }).audioClips[0]?.$audioClip.offsetFrames).toBe(480);
    expect(p.report.different.find((d) => d.what === PLACEMENT_UNCERTAIN)?.detail).toBe('Loop: skip 0.010 s at 48 kHz, skip 0.011 s at 44.1 kHz');
    expect(p.report.different.find((d) => d.what === RATE_UNKNOWN_CHECK_BY_EAR)?.count).toBe(1);
    expect(p.report.notCarried.some((n) => [PLACEMENT_UNCERTAIN, RATE_UNKNOWN_CHECK_BY_EAR, PLACEMENT_DIFFERS].includes(n.what))).toBe(false); // D-403: a difference, never refused
    expect(p.report.notCarried.some((n) => n.what === CLIP_ATTR_NOT_CARRIED)).toBe(false);
  });

  it('S-620 r4: the project rate is inferred from a track whose Edit and DB agree at one rate, and used for DB-only clips; conflicting rates infer none', async () => {
    const snap2 = path.join(scratch, `snap-rate-${Date.now()}.sqlite`);
    fs.copyFileSync(path.join(scratch, 'snapshot.sqlite'), snap2);
    const w = new Database(snap2);
    const ins = w.prepare(`INSERT INTO audio_tracks (id, project_id, scene_id, track_index, display_name, raw_file_path, file_name, volume, offset_samples, binding_status) VALUES (?, ?, ?, ?, ?, ?, 'loop.wav', 0.6, ?, 'bound')`);
    const T2 = 'b2b2b2b2-0000-4000-8000-000000000620';
    const T3 = 'b3b3b3b3-0000-4000-8000-000000000620';
    ins.run(T2, fx.projectId, fx.ids.sceneA, 3, 'Loop Two', fx.media.loop, 4410); // 0.1 s at 44.1 kHz, 0.091875 s at 48 kHz
    ins.run(T3, fx.projectId, fx.ids.sceneA, 4, 'Loop Three', fx.media.loop, 4800); // 0.1 s at 48 kHz
    w.close();
    const store2 = new ReadonlyLegacyStore(snap2);
    const run2 = path.join(scratch, `run-rate-${Date.now()}`);
    fs.mkdirSync(run2);
    try {
      const clones2 = await clonePass(collectCloneRequests(store2, fx.projectId), run2, syntheticCloneDeps(fx.mediaFiles));
      const withTracks = (tracks: Array<[string, string, string]>): EditJson => {
        const e = editWithDrums();
        for (const [id, name, start] of tracks) (e.tracks as EditJsonTrack[]).push({ index: 90 + e.tracks.length, parent: null, element: 'TRACK', attrs: { name, sasTrackId: id }, plugins: [], audioClips: [{ attrs: { start, offset: '0.0', length: '0.1' } }] });
        return e;
      };
      const plan = (e: EditJson): BuiltPlan => buildConvertPlan({ store: store2, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones2.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)], fileHeader: (rel: string) => audioFileHeader(path.join(run2, rel)) });
      const off = (p: BuiltPlan, n: string): unknown => (trackInsert(p, n).track as { audioClips: Array<{ $audioClip: Record<string, unknown> }> }).audioClips[0]?.$audioClip.offsetFrames;
      // Loop Two's Edit start 0.1 s matches 4410 only at 44.1 kHz (Loop Three's Edit clip matches nothing: 4800 @44.1k = 0.1088 s, @48k = 0.1 s -> start 0.2 is neither)
      let p = plan(withTracks([[T2, 'Loop Two', '0.1'], [T3, 'Loop Three', '0.2']]));
      expect(p.report.different.find((d) => d.what === PLACEMENT_DIFFERS)?.detail).toContain('Loop Three');
      expect(p.report.different.find((d) => d.what === PLACEMENT_DIFFERS)?.count).toBe(1); // Loop Two matched at 44.1 kHz: no report
      expect(p.report.different.find((d) => d.what === RATE_INFERRED)?.detail).toBe('Loop: 44100 Hz');
      expect(off(p, 'Loop')).toBe(Math.round((480 / 44100) * 48000)); // 522: the DB-only head skip at the inferred rate
      expect(p.report.different.some((d) => d.what === PLACEMENT_UNCERTAIN || d.what === RATE_UNKNOWN_CHECK_BY_EAR)).toBe(false);
      // two tracks agreeing at different rates: no project rate, the DB-only clip falls back to 48 kHz, loudly
      p = plan(withTracks([[T2, 'Loop Two', '0.1'], [T3, 'Loop Three', '0.1']]));
      expect(p.report.different.find((d) => d.what === RATE_CONFLICT)?.detail).toBe('44100 Hz, 48000 Hz');
      expect(off(p, 'Loop')).toBe(480);
      expect(p.report.different.find((d) => d.what === PLACEMENT_UNCERTAIN)?.count).toBe(1);
      expect(p.report.different.some((d) => d.what === PLACEMENT_DIFFERS)).toBe(false);
    } finally {
      store2.close();
    }
  });

  it('S-620 r4: matchingRates and panLawIsLinear (-1 = PanLawDefault = linear)', () => {
    expect(matchingRates(4410, { start: 0.1, offset: 0 }, ENGINE_RATE_CANDIDATES)).toEqual([44100]);
    expect(matchingRates(-4800, { start: 0, offset: 0.1 }, ENGINE_RATE_CANDIDATES)).toEqual([48000]);
    expect(matchingRates(0, { start: 0, offset: 0 }, ENGINE_RATE_CANDIDATES)).toEqual([44100, 48000]);
    expect(matchingRates(44100 * 10, { start: 10, offset: 0 }, [48000])).toEqual([]); // 9.1875 s at 48 kHz
    for (const v of [null, '0', '-1', ' -1 ']) expect(panLawIsLinear(v)).toBe(true);
    for (const v of ['1', '2', '3', '4', 'x']) expect(panLawIsLinear(v)).toBe(false);
  });

  it('S-620 r2 (A3) dbPlacement: v1\'s signed offset_samples at the cue rate, else 48 kHz', () => {
    expect(dbPlacement(0, null)).toBeNull();
    expect(dbPlacement(null, null)).toBeNull();
    expect(dbPlacement(1.5, null)).toBeNull();
    expect(dbPlacement(44100, { sample_rate: 44100 })).toEqual({ positionS: 1, sourceOffsetS: 0, rate: 44100, rateFromCues: true });
    expect(dbPlacement(-24000, {})).toEqual({ positionS: 0, sourceOffsetS: 0.5, rate: 48000, rateFromCues: false });
    expect(faderPositionToDb(0.7408182206817179)).toBeCloseTo(0, 6);
    expect(faderPositionToDb(0)).toBe(-100);
  });

  it('S-620 clipCarry / editTrackPan: units and v1 defaults', () => {
    expect(clipCarry(undefined, null)).toEqual({ gainDb: 0, startFrames: 0, lengthFrames: null, offsetFrames: null, muted: false, notCarried: [], clips: 0 });
    const t = (clips: Array<Record<string, string>>, plugins: Array<Record<string, string>> = []): EditJsonTrack => ({ index: 0, parent: null, element: 'TRACK', attrs: {}, plugins: plugins.map((attrs, position) => ({ position, attrs, state: null, curves: [] })) as unknown as EditJsonTrack['plugins'], audioClips: clips.map((attrs) => ({ attrs })) });
    expect(clipCarry(t([{ start: '1.0', offset: '0.5', length: '1.0', gain: '-3' }]), { rate: 44100, frames: 44100 * 4 })).toMatchObject({ gainDb: -3, startFrames: 44100, offsetFrames: 22050, lengthFrames: 44100 });
    expect(clipCarry(t([{ start: '1.0', offset: '0.5' }]), null).notCarried).toEqual(['start=1.0', 'offset=0.5']);
    expect(clipCarry(t([{ length: '4.0' }, { length: '1' }]), { rate: 1000, frames: 4000 })).toMatchObject({ lengthFrames: null, clips: 2 });
    expect(editTrackPan(t([], [{ type: 'volume', pan: '0.38', enabled: '1' }]))).toBe(0.38);
    expect(editTrackPan(t([], [{ type: 'volume', pan: '0.38', enabled: '0' }]))).toBeNull();
    expect(editTrackPan(t([], [{ type: 'volume', pan: '7' }]))).toBe(1);
    expect(editTrackPan(t([], [{ type: 'volume' }]))).toBeNull();
    expect(editTrackPan(undefined)).toBeNull();
  });

  itConverts('D-452: a panel data value naming a file on this Mac is left out and reported, never carried', () => {
    const p = build();
    expect(p.report.notCarried.find((n) => n.what === 'panel data values naming files on this Mac (left out)')?.count).toBe(1);
    // every byte but protectedRoots (which names the v1 folders by design: stage B refuses a destination under them)
    const all = planFiles(p).filter((f) => f.rel !== 'plan/plan.json').map((f) => f.bytes.toString('utf8')).concat(canonicalJson({ ...p.plan, protectedRoots: [] })).join('\n');
    expect(all).not.toContain(fx.root);
    expect(all).not.toContain(fx.userData);
  });

  it('protectedRoots and the copy name', () => {
    const p = build();
    expect(p.plan.protectedRoots).toEqual([fx.userData, path.dirname(fx.media.kick)].sort());
    expect(p.plan.project.name).toBe('Synthetic Song (copy)');
    expect(copyName('A\u0007b')).toBe('Ab (copy)');
    expect(folderName('.a/b:c (copy)')).toBe('a-b-c (copy)');
  });
});

describe('§2.0 identity', () => {
  it('the fresh-id formula (a golden computed independently)', () => {
    expect(freshId(RUN, 'scene', fx.ids.sceneA)).toBe('a20ec874-a4dc-46ee-8eac-9c6dd4e6f6aa');
    expect((byCommand(build(), 'scene.insert')[0]?.params.scene as { id: string }).id).toBe('a20ec874-a4dc-46ee-8eac-9c6dd4e6f6aa');
  });

  it('deterministic for a fixed runId; two runIds share no entity id (T6)', () => {
    const a = planFiles(build()).map((f) => [f.rel, f.bytes.toString('hex')]);
    const b = planFiles(build()).map((f) => [f.rel, f.bytes.toString('hex')]);
    expect(a).toEqual(b);
    const ids = (p: BuiltPlan): Set<string> => new Set(canonicalJson(p.plan.intents).match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g) ?? []);
    const one = ids(build(RUN));
    const two = ids(build('1'.repeat(32)));
    expect(one.size).toBeGreaterThan(5);
    expect([...one].filter((x) => two.has(x))).toEqual([]);
  });

  it('T15 on the plan: no legacy id in any byte of the intents, files.json, blobs or report, in any case', () => {
    const p = build();
    const legacy = p.plan.legacyIds;
    expect(legacy).toEqual(expect.arrayContaining([fx.projectId, fx.ids.sceneA, fx.ids.midiTrack, fx.ids.audioTrack, fx.ids.sampleTrack, 'doc-0000-synthetic']));
    const bytes = planFiles(p)
      .filter((f) => f.rel !== 'plan/plan.json')
      .map((f) => f.bytes.toString('utf8'))
      .concat(canonicalJson({ ...p.plan, legacyIds: [] }))
      .join('\n')
      .toLowerCase();
    expect(legacy.filter((l) => bytes.includes(l.toLowerCase()))).toEqual([]);
  });

  it('T14 / R2-N1: the report names the source by hashes only', () => {
    const r = build().report;
    const text = canonicalJson(r);
    expect(text).not.toContain('doc-0000-synthetic');
    expect(text).not.toContain(fx.projectId);
    expect(r.source.documentIdSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.source.legacyProjectIdSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.source.nameShown).toBe('Synthetic Song');
  });
});

// ---- the core's strict shapes (Command::decode: every field) -----------------------------------------------------------

/** Two lines of the core's own package fixture (crates/package/tests/fixtures/v9-pre-volume-automation intents.jsonl, seq 1 and 2, at 30d9a7b): the model's encoder output. */
const CORE_FIXTURE = 'crates/package/tests/fixtures/v9-pre-volume-automation/Song.sasproject/intents.jsonl';
const SCENE_LINE = '{"clips":[],"deckId":"loop-a","index":0,"scene":{"buses":[],"chords":{"locked":false,"seed":null,"segments":[]},"data":{},"id":"72e8eb6a-962e-4804-acfa-1cffeb88d8c2","key":null,"kind":{"type":"scene"},"lengthBars":4,"levelDb":0,"meta":{},"meter":{"den":4,"num":4},"muted":false,"name":"Verse","tracks":[]}}';
const TRACK_LINE = '{"clip":{"id":"55dd29f4-8263-4054-873e-880cfc605c76","notes":[]},"index":0,"sceneId":"72e8eb6a-962e-4804-acfa-1cffeb88d8c2","track":{"audioClips":[],"busId":null,"chain":[],"clipId":"55dd29f4-8263-4054-873e-880cfc605c76","data":{},"id":"bc89b05e-f833-422f-989e-6a5ec1dc9132","kind":"midi","levelDb":0,"meta":{},"muted":false,"name":"Kick","pan":0,"role":null,"soloed":false}}';

describe("the plan's values are the model encoder's shapes (golden: a core package fixture)", () => {
  const sceneParams = {
    clips: [],
    deckId: 'loop-a',
    index: 0,
    scene: sceneValue({ id: '72e8eb6a-962e-4804-acfa-1cffeb88d8c2', name: 'Verse', lengthBars: 4, meter: { num: 4, den: 4 } }),
  };
  const trackParams = {
    clip: { id: '55dd29f4-8263-4054-873e-880cfc605c76', notes: [] },
    index: 0,
    sceneId: '72e8eb6a-962e-4804-acfa-1cffeb88d8c2',
    track: trackValue({ id: 'bc89b05e-f833-422f-989e-6a5ec1dc9132', name: 'Kick', role: null, busId: null, levelDb: 0, pan: 0, muted: false, soloed: false, clipId: '55dd29f4-8263-4054-873e-880cfc605c76', chain: [] }),
  };
  it('scene.insert and track.insert params equal the fixture lines byte for byte (canonical JSON)', () => {
    expect(canonicalJson(sceneParams)).toBe(SCENE_LINE);
    expect(canonicalJson(trackParams)).toBe(TRACK_LINE);
  });
  const CORE = path.join(os.userInfo().homedir, 'sas-lab', 'sas-engine-core');
  (fs.existsSync(path.join(CORE, '.git')) ? it : it.skip)('the pinned lines are the core repo\'s own (30d9a7b)', () => {
    const lines = execFileSync('git', ['-C', CORE, 'show', `30d9a7b:${CORE_FIXTURE}`]).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { seq: number; params: unknown });
    expect(canonicalJson(lines.find((l) => l.seq === 1)?.params)).toBe(SCENE_LINE);
    expect(canonicalJson(lines.find((l) => l.seq === 2)?.params)).toBe(TRACK_LINE);
  });
  it('every scene.insert and track.insert of the plan carries every field; clipId names params.clip', () => {
    const p = build();
    const sceneKeys = Object.keys(JSON.parse(SCENE_LINE).scene).sort();
    const trackKeys = Object.keys(JSON.parse(TRACK_LINE).track).sort();
    for (const i of byCommand(p, 'scene.insert')) {
      expect(Object.keys(i.params).sort()).toEqual(['clips', 'deckId', 'index', 'scene']);
      expect(Object.keys(i.params.scene as object).sort()).toEqual(sceneKeys);
    }
    for (const i of byCommand(p, 'track.insert')) {
      expect(Object.keys(i.params).sort()).toEqual(['clip', 'index', 'sceneId', 'track']);
      // S-627: volumeAutomation (the lane placeholder) is the one optional field (absent = no lane; the fixture predates it)
      expect(Object.keys(i.params.track as object).filter((k) => k !== 'volumeAutomation').sort()).toEqual(trackKeys);
      expect((i.params.track as { clipId: string }).clipId).toBe((i.params.clip as { id: string }).id);
    }
  });
  it('project.setMeter keeps num/den at the top level', () => {
    // the fixture is 4/4 (no intent); the shape, from the builder's own code path:
    expect(byCommand(build(), 'project.setMeter')).toEqual([]);
  });
});

describe('$external rules the core resolves by', () => {
  it('zeros count as absent ids', () => {
    expect(idOrAbsent('00000000')).toBe('');
    expect(idOrAbsent('0')).toBe('');
    expect(idOrAbsent('0x0')).toBe('');
    expect(idOrAbsent('6e1cebf4')).toBe('6e1cebf4');
  });
  it('a .vst3 filename or (S-569 AU9) an AU identifier resolves; a VST2, an AU bundle path or anything else is dropped and reported', () => {
    expect(isVst3Filename('/Library/Audio/Plug-Ins/VST3/Surge XT.vst3')).toBe(true);
    expect(isVst3Filename('AudioUnit:Synths/aumu,abcd,efgh')).toBe(false);
    expect(isCarriedExternalFilename('AudioUnit:Synths/aumu,abcd,efgh')).toBe(true);
    expect(isCarriedExternalFilename('/Library/Audio/Plug-Ins/Components/X.component')).toBe(false); // malformed to the core
    expect(isCarriedExternalFilename('/Library/Audio/Plug-Ins/VST/X.vst')).toBe(false);
    const p = build();
    for (const t of byCommand(p, 'track.insert')) {
      for (const c of (t.params.track as { chain: Array<{ $external?: { legacy: { filename: string } } }> }).chain) {
        // the Edit's six attributes resolve by a .vst3 filename or an AU identifier; a blob rebuild by its plugin identifier (S-559)
        if (c.$external) expect(typeof (c.$external.legacy as { juceIdentifier?: string }).juceIdentifier === 'string' || isCarriedExternalFilename(c.$external.legacy.filename)).toBe(true);
      }
    }
    expect(p.report.notCarried.find((n) => n.what === NOT_CARRIED_FORMAT)).toBeUndefined(); // the fixture's only non-VST3 is an AU
    expect(p.report.notCarried.find((n) => n.what.startsWith('plugins that are not VST3'))).toBeUndefined();
  });
});

// ---- round 3 (convert-arr b639ca1): arrangements, D28 side files, blob-valued entity data -------------------------------

/** The core's round3_plan shapes (crates/convert/tests/common/mod.rs at b639ca1), its literal ids and values. */
const R3_ARR_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const R3_SHA = 'b'.repeat(64);
const R3_ARR_INTENT = `{"command":"arrangement.insert","params":{"arrangementId":"${R3_ARR_ID}","doc":{"$arrangementDoc":"${R3_SHA}"}}}`;
const R3_DATA_INTENT = `{"command":"entity.setData","params":{"key":"drum/kit","ref":{"$data":"${R3_SHA}"},"target":{"kind":"project"},"undo":true}}`;

describe('round 3: the core\'s exact shapes (golden: the core\'s round3_plan)', () => {
  it('arrangement.insert and entity.setData are the core\'s intents byte for byte', () => {
    expect(canonicalJson(arrangementInsertIntent(R3_ARR_ID, R3_SHA))).toBe(R3_ARR_INTENT);
    expect(canonicalJson(setDataIntent({ kind: 'project' }, 'drum/kit', R3_SHA, true))).toBe(R3_DATA_INTENT);
  });
  const CORE = path.join(os.userInfo().homedir, 'sas-lab', 'sas-engine-core');
  (fs.existsSync(path.join(CORE, '.git')) ? it : it.skip)('the pinned shapes are the core fixture\'s own (b639ca1)', () => {
    const src = execFileSync('git', ['-C', CORE, 'show', 'b639ca1:crates/convert/tests/common/mod.rs']).toString();
    expect(src).toContain(`pub const ARR_ID: &str = "${R3_ARR_ID}";`);
    expect(src).toContain('"params": {"arrangementId": ARR_ID, "doc": {"$arrangementDoc": doc_sha}}}));');
    expect(src).toContain('"params": {"target": {"kind": "project"}, "key": DATA_KEY, "ref": {"$data": value_sha}, "undo": true}}));');
    expect(src).toContain('{"method": "journal.put", "params": {"body": "Notes for the copy.\\n"}},');
    expect(src).toContain('{"method": "pluginData.put", "params": {"pluginId": "lyrics", "scope": "arrangement", "scopeId": ARR_ID,');
  });
});

describe('round 3: what the plan now carries', () => {
  const arrIntent = (p: BuiltPlan): Intent => {
    const a = byCommand(p, 'arrangement.insert');
    expect(a.length).toBe(1);
    return a[0] as Intent;
  };
  const docOf = (p: BuiltPlan): Record<string, unknown> => {
    const sha = ((arrIntent(p).params.doc as { $arrangementDoc: string }).$arrangementDoc);
    return JSON.parse((p.blobs.get(sha) as Buffer).toString('utf8')) as Record<string, unknown>;
  };

  it('the arrangement: only {arrangementId, doc}; doc.id = arrangementId; doc.projectId = the copy\'s project id', () => {
    const p = build();
    const it0 = arrIntent(p);
    expect(Object.keys(it0.params).sort()).toEqual(['arrangementId', 'doc']);
    const doc = docOf(p);
    expect(doc.id).toBe(it0.params.arrangementId);
    expect(doc.projectId).toBe(p.plan.project.id);
    expect(it0.params.arrangementId).not.toBe(fx.ids.arrangement);
    expect(p.report.carried.arrangements).toBe(1);
    // after every scene and track exists (stage B applies intents in order)
    const idx = p.plan.intents.findIndex((i) => i.command === 'arrangement.insert');
    expect(p.plan.intents.slice(idx).some((i) => i.command === 'track.insert' || i.command === 'scene.insert')).toBe(false);
  });

  it('v1\'s document, pruned to what is carried and remapped: the clone\'s placement and the deleted track\'s lane go', () => {
    const p = build();
    const doc = docOf(p) as { variants: Record<string, { sceneId: string; layers: Record<string, unknown> }>; instances: Record<string, { variantId: string }> };
    expect(Object.keys(doc.instances)).toEqual(['i00001']); // instance ids are kept (§2.0)
    expect(Object.keys(doc.variants)).toEqual(['v00001']);
    const v = doc.variants.v00001 as { sceneId: string; layers: Record<string, unknown> };
    expect(v.sceneId).toBe(freshId(RUN, 'scene', fx.ids.sceneA));
    expect(Object.keys(v.layers)).toEqual([freshId(RUN, 'track', fx.ids.midiTrack)]);
    const nc = p.report.notCarried.map((n) => n.what);
    expect(nc).toContain('arrangement placements of scenes not carried');
    expect(nc).toContain('arrangement lanes of tracks not carried');
  });

  it('side files: the journal first, then arrangement-scope panel data with the new scope id and remapped values', () => {
    const p = build();
    const sf = p.plan.sideFiles as SideFile[];
    expect(sf[0]).toEqual({ method: 'journal.put', params: { body: 'Notes for the copy.\n' } });
    const newArr = arrIntent(p).params.arrangementId as string;
    const lyr = sf.find((f) => f.method === 'pluginData.put' && f.params.key === 'song') as Extract<SideFile, { method: 'pluginData.put' }>;
    expect(lyr.params).toMatchObject({ pluginId: 'sas:lyrics', scope: 'arrangement', scopeId: newArr });
    const lv = lyr.params.value as { arrangementId: string; sections: Record<string, { sceneId: string; voiceTrackDbId: string }> };
    expect(lv.arrangementId).toBe(newArr);
    expect(lv.sections.i00001).toMatchObject({ sceneId: freshId(RUN, 'scene', fx.ids.sceneA), voiceTrackDbId: freshId(RUN, 'track', fx.ids.midiTrack) });
    const split = sf.find((f) => f.method === 'pluginData.put' && f.params.key === 'compose-mute-split') as Extract<SideFile, { method: 'pluginData.put' }>;
    expect((split.params.value as { mutedTrackIds: string[] }).mutedTrackIds).toEqual([freshId(RUN, 'track', fx.ids.padTrack)]);
    for (const f of sf) expect(Object.keys(f.params)).not.toEqual(expect.arrayContaining(['ifSha']));
    expect(p.report.carried.sideFiles).toBe(sf.length);
  });

  it('entity data: {target, key, ref: $data, undo} with the value in a blob; ids inside remapped; prompts carried', () => {
    const p = build();
    const data = byCommand(p, 'entity.setData');
    for (const d of data) expect(Object.keys(d.params).sort()).toEqual(['key', 'ref', 'target', 'undo']);
    const kit = data.find((d) => d.params.key === 'sas-drum-plugin/kit') as Intent;
    expect(kit.params.target).toEqual({ kind: 'project' });
    const v = JSON.parse((p.blobs.get((kit.params.ref as { $data: string }).$data) as Buffer).toString()) as { voice: string; gain: number };
    expect(v).toEqual({ gain: 0.5, pattern: [1, 0, 1, 0], voice: freshId(RUN, 'track', fx.ids.midiTrack) });
    const prompt = data.find((d) => d.params.key === 'app/contractPrompt') as Intent;
    expect(prompt.params.target).toEqual({ kind: 'scene', id: freshId(RUN, 'scene', fx.ids.sceneB) });
    expect(JSON.parse((p.blobs.get((prompt.params.ref as { $data: string }).$data) as Buffer).toString())).toBe('dark and slow');
    expect(p.report.carried.dataValues).toBe(data.length);
  });

  itConverts('the whole plan still validates against the round 3 schema and carries no legacy id in any byte (T15)', () => {
    const p = build();
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(p.plan)))).toBe(true);
    const bytes = planFiles(p).filter((f) => f.rel !== 'plan/plan.json').map((f) => f.bytes.toString('utf8')).concat(canonicalJson({ ...p.plan, legacyIds: [] })).join('\n').toLowerCase();
    expect(p.plan.legacyIds).toContain(fx.ids.arrangement);
    expect(p.plan.legacyIds.filter((l) => bytes.includes(l.toLowerCase()))).toEqual([]);
  });
});

describe('R3-N5 (core e1ef92b): the four rules the schema now holds on command', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(planSchema);
  const base = (): Record<string, unknown> => JSON.parse(canonicalJson(build().plan)) as Record<string, unknown>;
  const withIntent = (it: unknown): Record<string, unknown> => {
    const p = base();
    (p.intents as unknown[]).push(it);
    return p;
  };
  const sha = 'c'.repeat(64);

  itConverts("stage A's plan satisfies all four (it has an arrangement.insert and $data refs)", () => {
    const p = base();
    expect((p.intents as Array<{ command: string }>).some((i) => i.command === 'arrangement.insert')).toBe(true);
    expect(validate(p)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });
  itConverts('1: arrangement.insert params are exactly {arrangementId, doc: $arrangementDoc}', () => {
    expect(validate(withIntent(arrangementInsertIntent('a1', sha)))).toBe(true);
    expect(validate(withIntent({ command: 'arrangement.insert', params: { arrangementId: 'a1', doc: { $arrangementDoc: sha }, log: 'x' } }))).toBe(false);
    expect(validate(withIntent({ command: 'arrangement.insert', params: { arrangementId: 'a1', doc: 'intent-data/x.json' } }))).toBe(false);
  });
  itConverts('2 + 3: an object ref in entity.setData is $data, with no blobs or ids beside it', () => {
    expect(validate(withIntent(setDataIntent({ kind: 'project' }, 'p/k', sha, true)))).toBe(true);
    expect(validate(withIntent({ command: 'entity.setData', params: { target: { kind: 'project' }, key: 'p/k', ref: { $file: 'f0' }, undo: true } }))).toBe(false);
    expect(validate(withIntent({ command: 'entity.setData', params: { target: { kind: 'project' }, key: 'p/k', ref: { $data: sha }, blobs: [], undo: true } }))).toBe(false);
    expect(validate(withIntent({ command: 'entity.setData', params: { target: { kind: 'project' }, key: 'p/k', ref: { $data: sha }, ids: [], undo: true } }))).toBe(false);
  });
  itConverts('4: a string ref is refused; null (a delete) passes', () => {
    expect(validate(withIntent({ command: 'entity.setData', params: { target: { kind: 'project' }, key: 'p/k', ref: `data/${sha}.json`, undo: true } }))).toBe(false);
    expect(validate(withIntent({ command: 'entity.setData', params: { target: { kind: 'project' }, key: 'p/k', ref: null, undo: true } }))).toBe(true);
  });
  it('every entity.setData stage A writes has an object $data ref (never a string, never null)', () => {
    for (const d of byCommand(build(), 'entity.setData')) expect(Object.keys(d.params.ref as object)).toEqual(['$data']);
  });
});

describe("S-538: a DB state goes as v1's wrapper reads it", () => {
  it("the Pad's raw wrapper: the blob is its pluginState text, encoding raw (never the wrapper)", () => {
    const p = build();
    const pad = (trackInsert(p, 'Pad').track as { chain: Array<{ $external: { state: { blob: string; encoding: string } | null } }> }).chain[0];
    expect(pad?.$external.state?.encoding).toBe('raw');
    expect((p.blobs.get(pad?.$external.state?.blob as string) as Buffer).toString('utf8')).toBe(PAD_STATE);
    expect(p.report.slotSources.db).toBe(1);
  });
});

describe('S-539: hostNotCarried (warn per song, visible, never silent)', () => {
  it('one entry per plugin with a non-default Dry/Wet, its v1 homes merged; defaults are not flagged', () => {
    const r = build().report;
    expect(r.hostNotCarried).toEqual([
      { owner: 'Bass', plugin: 'CHOWTapeModel', dry: 0.2, wet: 0.8, homes: ['edit', 'trackFx'] },
      { owner: 'Kick', plugin: 'Kick Clip', dry: 0.1, wet: 0.9, homes: ['trackFx'] },
      { owner: 'Pad', plugin: 'Surge XT', dry: 0.5, wet: 0.5, homes: ['freezeSnapshot'] },
      { owner: 'Sas bass plugin bus', plugin: 'Bus Verb', dry: 0.25, wet: 0.75, homes: ['panelBus'] },
    ]);
  });
  it('it counts in "what will not come across", so the verdict says partial', () => {
    const r = build().report;
    expect(r.notCarried.find((n) => n.what.startsWith('plugin Dry/Wet settings the new engine cannot hold yet (hostNotCarried'))?.count).toBe(4);
  });
  it("utility plugins (the fader) are never flagged; a default host is not a loss", () => {
    expect(nonDefaultHost({ dry: 0, wet: 1 })).toBeNull();
    expect(nonDefaultHost({ dry: 0.0000001, wet: 1 })).toBeNull(); // within 1 ppm, as the engine compares
    expect(nonDefaultHost({ dry: 0, wet: 0.5 })).toEqual({ dry: 0, wet: 0.5 });
    expect(nonDefaultHost(undefined)).toBeNull();
    expect(build().report.hostNotCarried.some((h) => h.plugin === 'Volume & Pan')).toBe(false);
  });
  it('the track FX blob still goes verbatim as app data, with its key remapped (no legacy id in the key)', () => {
    const p = build();
    const fx = byCommand(p, 'entity.setData').find((d) => String(d.params.key).endsWith(':externalFx')) as Intent;
    expect(fx.params.key).toBe(`sas.track-fx/track:${freshId(RUN, 'track', fx_ids().midiTrack)}:externalFx`);
    const value = JSON.parse((p.blobs.get((fx.params.ref as { $data: string }).$data) as Buffer).toString()) as { fx: Array<{ host: unknown }> };
    expect(value.fx[0]?.host).toEqual({ dry: 0.2, wet: 0.8 });
  });
});
function fx_ids(): V1Fixture['ids'] {
  return fx.ids;
}

describe('S-557: panel bus FX chains are carried (the Edit owns the structure, the blob the raw state)', () => {
  const busOf = (p: BuiltPlan): { chain: Array<{ $external: { id: string; enabled: boolean; legacy: { name: string; filename: string; uniqueId: string; uid: string }; state: { blob: string; encoding: string } | null } }> } =>
    byCommand(p, 'bus.insert')[0]?.params.bus as never;

  it("the chain in the Edit folder's order: externals with identity from the Edit, state + enabled from the blob", () => {
    const p = build(RUN, editWithBus());
    const chain = busOf(p).chain;
    expect(chain.map((c) => (c.$external ? c.$external.legacy.name : (c as unknown as { builtin: string }).builtin))).toEqual(['Bus Verb', 'compressor', 'Bus Comp', 'AU Echo', 'Edit Only Rift']); // S-569 AU9: the AU is carried
    const [verb, , comp, , rift] = chain;
    expect(verb?.$external.legacy).toMatchObject({ filename: '/Library/Audio/Plug-Ins/VST3/Raum.vst3', uniqueId: '1111aaaa', uid: '' }); // a zero uid is absent
    expect(verb?.$external.state?.encoding).toBe('raw'); // the blob's rawState wins (v1 re-applies it over the Edit)
    expect((p.blobs.get(verb?.$external.state?.blob as string) as Buffer).toString()).toBe('AAAA');
    expect(comp?.$external.enabled).toBe(false); // the blob's enabled flag
    expect((p.blobs.get(comp?.$external.state?.blob as string) as Buffer).toString()).toBe('QkJCQg==');
    expect(rift?.$external).toMatchObject({ enabled: false, state: { encoding: 'juce-memoryblock' } }); // Edit-only: the Edit's state
    expect((p.blobs.get(rift?.$external.state?.blob as string) as Buffer).toString()).toBe('9.RIFT');
  });

  it('what cannot come across is reported by name: a built-in, a blob entry the Edit lacks; Dry/Wet stays hostNotCarried', () => {
    const r = build(RUN, editWithBus()).report;
    const nc = Object.fromEntries(r.notCarried.map((n) => [n.what, n]));
    expect(nc['built-in effects of the older project format not carried']).toBeUndefined(); // S-558: the bus compressor is carried
    expect(nc[NOT_CARRIED_FORMAT]).toBeUndefined(); // S-569 AU9: the bus AU is carried (its test below)
    expect(nc['bus effects missing from the Edit copy (not carried)']).toMatchObject({ count: 1, detail: 'Sas bass plugin bus: Ghost Delay' });
    expect(nc['bus effects (not mapped in this build)']).toBeUndefined();
    expect(r.hostNotCarried.find((h) => h.plugin === 'Bus Verb')).toMatchObject({ dry: 0.25, wet: 0.75, homes: ['panelBus'] });
  });

  it('with no Edit folder for the bus, every blob entry is reported by name (nothing guessed)', () => {
    const p = build();
    expect(busOf(p).chain).toEqual([]);
    expect(p.report.notCarried.find((n) => n.what === 'bus effects with no Edit copy to name them by (not carried)')).toMatchObject({ count: 3, detail: 'Sas bass plugin bus: Bus Verb; Sas bass plugin bus: Bus Comp; Sas bass plugin bus: Ghost Delay' });
  });

  itConverts('the plan with bus chains validates against the pinned schema, carries no legacy id, and has fresh slot ids', () => {
    const p = build(RUN, editWithBus());
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(p.plan)))).toBe(true);
    const ids = busOf(p).chain.map((c) => (c.$external ? c.$external.id : (c as unknown as { id: string }).id));
    expect(new Set(ids).size).toBe(ids.length);
    const bytes = planFiles(p).filter((f) => f.rel !== 'plan/plan.json').map((f) => f.bytes.toString('utf8')).concat(canonicalJson({ ...p.plan, legacyIds: [] })).join('\n').toLowerCase();
    expect(p.plan.legacyIds.filter((l) => bytes.includes(l.toLowerCase()))).toEqual([]);
  });
});

describe('S-558: the legacy engine built-ins and samplers (with the red team fixes)', () => {
  const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => (trackInsert(p, name).track as { chain: Array<Record<string, unknown>> }).chain;
  const ncOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));

  it('B2: a drum-sampler track keeps the core sampler (never Surge), and its sounds are reported NOT carried, by track name; no C7 claim', () => {
    const p = build(RUN, editWithDrums());
    const chain = chainOf(p, 'Drums');
    expect(chain[0]).toMatchObject({ type: 'sampler', id: freshId(RUN, 'slot', `slot:${DRUMS}:1`) }); // zones: S-559 below
    expect(ncOf(p)['sampler sounds: not carried yet, S-559']).toBeUndefined(); // S-559: the real per-zone outcome
    expect(JSON.stringify(p.report)).not.toMatch(/first open|C7/);
  });

  it("B1: a frozen chain's bypass flags come from the freeze (chain_state_json here), never the Edit's (all off after a freeze)", () => {
    const chain = chainOf(build(RUN, editWithDrums()), 'Drums');
    expect(chain.map((c) => [c.type ?? 'external', (c as { builtin?: string }).builtin ?? '', c.enabled])).toEqual([
      ['sampler', '', true], // Edit says 0; the freeze says on
      ['tracktion', 'reverb', false], // the freeze says on, but it sits ahead of the sampler v1 hears: silent in v1, carried off
      ['tracktion', 'compressor', false], // Edit says 1; the freeze says off
    ]);
  });

  it('B1: with a snapshot, the snapshot owns bypass (the Pad reverb the Edit says is off plays)', () => {
    const chain = chainOf(build(RUN, editWithDrums()), 'Pad');
    expect(chain[1]).toMatchObject({ type: 'tracktion', builtin: 'reverb', enabled: true });
  });

  it('B1: every frozen track is named; a frozen slot the freeze does not name is carried on, the track reported by name', () => {
    const p = build(RUN, editWithDrums());
    expect(ncOf(p)['frozen tracks whose bypass flags could not be read (their effects carried on)']).toBeUndefined(); // every slot paired
    const different = Object.fromEntries(p.report.different.map((d) => [d.what, d]));
    expect(different['frozen tracks arrive live, unfrozen']?.detail).toBe('Pad; Drums');
    const e = editWithDrums();
    const drums = (e.tracks as Array<{ attrs: Record<string, string>; plugins: unknown[] }>).find((t) => t.attrs.sasTrackId === DRUMS);
    drums?.plugins.push({ position: 6, attrs: { type: 'chorus', name: 'Chorus', enabled: '0' }, state: null, curves: [] });
    const q = build(RUN, e);
    expect(ncOf(q)['frozen tracks whose bypass flags could not be read (their effects carried on)']).toMatchObject({ count: 1, detail: 'Drums' });
    expect(chainOf(q, 'Drums').find((c) => (c as { builtin?: string }).builtin === 'chorus')).toMatchObject({ enabled: true }); // never the Edit's 0
  });

  it('B3: an audio track carries its FX chain (an external, a built-in), with no instrument slot', () => {
    const chain = chainOf(build(RUN, editWithDrums()), 'Loop');
    expect(chain.map((c) => (c.$external ? 'external' : (c as { builtin: string }).builtin))).toEqual(['external', 'delay']);
    expect(chain[1]).toMatchObject({ settings: { length: 250 } });
  });

  it('S2: automation on a built-in or an external is counted and named (deferred, D-436)', () => {
    expect(ncOf(build(RUN, editWithDrums()))['plugin parameter automation (deferred)']).toMatchObject({ count: 2, detail: 'Loop: Delay (2)' });
  });

  it('S5: a stale Edit sampler behind a DB VST is never inserted; reported by name', () => {
    const p = build(RUN, editWithDrums());
    expect(chainOf(p, 'Keys').some((c) => c.type === 'sampler')).toBe(false);
    expect(ncOf(p)["samplers left in the Edit behind the track's instrument (not carried)"]).toMatchObject({ detail: 'Keys' });
  });

  it('NITs: a built-in ahead of the instrument is reported as moved; a keyed compressor\'s routing is reported; unknown built-ins by name', () => {
    const p = build(RUN, editWithDrums());
    const different = Object.fromEntries(p.report.different.map((d) => [d.what, d]));
    expect(different['effects ahead of the instrument were silent in v1; carried switched off']?.detail).toBe('Drums: Reverb');
    expect(ncOf(p)['compressor sidechain routing (not carried)']?.detail).toBe('Drums: Compressor');
    expect(ncOf(p)['built-in effects of the older project format not carried']?.detail).toBe('Drums: Pitch Shifter: a built-in the new engine does not have (pitchShifter)');
    expect(Object.keys(ncOf(p)).join('\n')).not.toMatch(/tracktion/i); // E04: the report never names the old engine framework
  });

  it('S3: the Edit bus folder\'s own Dry/Wet joins hostNotCarried (home edit), under the panel\'s display name', () => {
    const e = editWithBus();
    const folder = (e.tracks as Array<{ plugins: Array<{ attrs: Record<string, string> }> }>)[1];
    if (folder?.plugins[4]) folder.plugins[4].attrs = { ...folder.plugins[4].attrs, dry: '0.1', wet: '0.9' };
    const r = build(RUN, e).report;
    expect(r.hostNotCarried.find((h) => h.plugin === 'Edit Only Rift')).toEqual({ owner: 'Sas bass plugin bus', plugin: 'Edit Only Rift', dry: 0.1, wet: 0.9, homes: ['edit'] });
  });

  itConverts('the plan with built-in, sampler and audio-track chains validates against the pinned schema; no legacy id in any byte', () => {
    const p = build(RUN, editWithDrums());
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(p.plan)))).toBe(true);
    const bytes = planFiles(p).filter((f) => f.rel !== 'plan/plan.json').map((f) => f.bytes.toString('utf8')).concat(canonicalJson({ ...p.plan, legacyIds: [] })).join('\n').toLowerCase();
    expect(p.plan.legacyIds.filter((l) => bytes.includes(l.toLowerCase()))).toEqual([]);
  });
});

describe('S1: a report item never drops a name silently', () => {
  it('past 2 KiB the detail ends with "… and N more"', () => {
    const rep = new Report();
    for (let i = 0; i < 300; i++) rep.not('things', 1, `name-${String(i).padStart(3, '0')}`);
    const [it] = rep.items('not');
    expect(it?.count).toBe(300);
    const shown = (it?.detail ?? '').split('; ').filter((x) => x.startsWith('name-')).length;
    expect(it?.detail).toMatch(new RegExp(`… and ${300 - shown} more$`));
    expect(shown).toBeGreaterThan(100);
  });
  it('the same name is kept once; diff items carry names too', () => {
    const rep = new Report();
    rep.diff('d', 1, 'A');
    rep.diff('d', 1, 'A');
    rep.diff('d', 1, 'B');
    expect(rep.items('diff')).toEqual([{ what: 'd', count: 3, detail: 'A; B' }]);
  });
});

describe("track FX blobs, as v1 restores them (S-023: no rawState replay over an insert the Edit restored)", () => {
  it('a paired insert keeps its Edit state (never the blob rawState); an entry the Edit lacks is reported by name', () => {
    const p = build();
    const chain = (trackInsert(p, 'Bass').track as { chain: Array<{ $external?: { legacy: { name: string }; state: { blob: string } | null } }> }).chain;
    const chow = chain.find((c) => c.$external?.legacy.name === 'CHOWTapeModel');
    expect(chow?.$external?.state).toBeNull(); // the Edit holds no state for it; the blob's 'AAAA' is never used
    const nc = Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));
    // S-559: Clean EQ goes in by its plugin identifier; the legacy Kick Clip entry (no identifier) is reported (B3)
    expect(nc['track effects v1 rebuilds from its FX blob with no identifier (not carried)']).toMatchObject({ count: 1, detail: 'Kick: Kick Clip' });
  });
});

describe('re-read AMEND: A1 name binding, A2/A3 v1 pairChain, NITs', () => {
  const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => (trackInsert(p, name).track as { chain: Array<Record<string, unknown>> }).chain;
  const ncOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));
  const diffOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.different.map((n) => [n.what, n]));
  const editTrack = (index: number, name: string, plugins: unknown[], sasTrackId?: string): unknown => ({ index, parent: null, element: 'TRACK', attrs: { name, ...(sasTrackId ? { sasTrackId } : {}) }, plugins });
  const vitalAt = (position: number): unknown => ({ position, attrs: { type: 'vst', name: 'Vital', filename: '/Library/Audio/Plug-Ins/VST3/Vital.vst3', uniqueId: '6e1cebf4', uid: '1', manufacturer: 'Vital Audio', enabled: '1' }, state: { text: '2.PADSTATE' }, curves: [] });

  it('A1: an unstamped Edit TRACK binds to the row by its unique name (as v1), so the Pad plays its Edit instrument, not the S-332 Surge', () => {
    const e = edit();
    (e.tracks as unknown[]).push(editTrack(1, 'Pad', [vitalAt(0)]));
    const p = build(RUN, e);
    expect((chainOf(p, 'Pad')[0] as { $external: { legacy: { name: string } } }).$external.legacy.name).toBe('Vital');
    expect(diffOf(p)['tracks matched to the Edit by their name (no stamp), as v1 does']?.detail).toBe('Pad');
    expect(diffOf(p)['tracks with no instrument get the default Surge XT']).toBeUndefined();
  });

  it('A1: a name that is not unique on the Edit side binds nothing (v1 refuses a greedy name bind); the Edit tracks are reported by name', () => {
    const e = edit();
    (e.tracks as unknown[]).push(editTrack(1, 'Pad', [vitalAt(0)]), editTrack(2, 'Pad', [vitalAt(0)]));
    const p = build(RUN, e);
    expect((chainOf(p, 'Pad')[0] as { $external: { legacy: { name: string } } }).$external.legacy.name).toBe('Surge XT');
    expect(ncOf(p)['Edit tracks no row claims (their plugins are not carried)']).toMatchObject({ count: 2, detail: 'Pad (1 plugins)' });
  });

  it('A1: an orphan Edit TRACK (no row: S-242) with real plugins is reported by name; furniture-only tracks are not', () => {
    const e = edit();
    (e.tracks as unknown[]).push(editTrack(1, 'Ghost Lead', [vitalAt(0), { position: 1, attrs: { type: 'volume' }, state: null, curves: [] }]), editTrack(2, 'Empty', [{ position: 0, attrs: { type: 'level' }, state: null, curves: [] }]));
    expect(ncOf(build(RUN, e))['Edit tracks no row claims (their plugins are not carried)']).toMatchObject({ count: 1, detail: 'Ghost Lead (1 plugins)' });
  });

  it('A2: built-ins with no name attribute pair by the engine display name; a mismatched identity at the same index is NOT paired (no bare-index fallback)', () => {
    const e = editWithDrums();
    const drums = (e.tracks as Array<{ attrs: Record<string, string>; plugins: Array<{ position: number; attrs: Record<string, string> }> }>).find((t) => t.attrs.sasTrackId === DRUMS);
    for (const pl of drums?.plugins ?? []) delete pl.attrs.name; // as corpus built-ins are
    const pitch = drums?.plugins.find((pl) => pl.position === 3);
    if (pitch) pitch.attrs = { type: 'phaser', enabled: '0' }; // the freeze names "Pitch Shifter" at index 3
    const p = build(RUN, e);
    expect(chainOf(p, 'Drums').map((c) => [c.type ?? 'external', (c as { builtin?: string }).builtin ?? '', c.enabled])).toEqual([
      ['sampler', '', true],
      ['tracktion', 'reverb', false], // ahead of the sampler v1 hears: silent in v1, carried off
      ['tracktion', 'compressor', false],
      ['tracktion', 'phaser', true], // unpaired: carried on, and reported
    ]);
    expect(ncOf(p)['frozen tracks whose bypass flags could not be read (their effects carried on)']).toMatchObject({ detail: 'Drums' });
  });

  it('A2: the itemID pairs first (the Pad reverb paired by its id although it moved slot)', () => {
    const e = editWithDrums();
    const pad = (e.tracks as Array<{ attrs: Record<string, string>; plugins: Array<{ position: number; attrs: Record<string, string> }> }>).find((t) => t.attrs.sasTrackId === fx.ids.padTrack);
    const rev = pad?.plugins.find((pl) => pl.attrs.type === 'reverb');
    if (rev) {
      rev.position = 7;
      rev.attrs = { type: 'reverb', id: 'i9', enabled: '0' };
    }
    expect(chainOf(build(RUN, e), 'Pad').find((c) => (c as { builtin?: string }).builtin === 'reverb')).toMatchObject({ enabled: true });
  });

  it('A3: each slot takes the state of the snapshot entry it paired with; duplicates pair positionally, as v1', () => {
    const p = build(RUN, editWithDrums());
    const twins = chainOf(p, 'Pad').filter((c) => (c as { $external?: { legacy: { name: string } } }).$external?.legacy.name === 'Twin Delay') as Array<{ $external: { enabled: boolean; state: { blob: string; encoding: string } } }>;
    expect(twins.map((t) => [t.$external.enabled, (p.blobs.get(t.$external.state.blob) as Buffer).toString(), t.$external.state.encoding])).toEqual([
      [true, 'QUFB', 'raw'],
      [false, 'QkJC', 'raw'],
    ]);
  });

  it('NITs: an empty volume curve is no lane (S-627: nothing carried, nothing reported); a stale sampler does not make later effects "ahead"', () => {
    const p = build(RUN, editWithDrums());
    expect((trackInsert(p, 'Loop').track as { volumeAutomation?: unknown }).volumeAutomation).toBeUndefined();
    expect(Object.keys(ncOf(p)).some((n) => n.startsWith('volume automation'))).toBe(false);
    expect(diffOf(p)['effects ahead of the instrument were silent in v1; carried switched off']?.detail).toBe('Drums: Reverb'); // not Keys
    expect(chainOf(p, 'Keys').some((c) => (c as { builtin?: string }).builtin === 'reverb')).toBe(true);
  });

  it('NITs: the track-FX blob key matches in any case; a blob entry is never paired with the instrument', () => {
    const e = edit();
    const bass = (e.tracks as Array<{ plugins: Array<{ position: number; attrs: Record<string, string> }> }>)[0];
    const vital = bass?.plugins.find((pl) => pl.attrs.name === 'Vital');
    if (vital) vital.attrs = { ...vital.attrs, id: 'x2' }; // the blob's "Clean EQ" entry names the instrument's itemID
    const nc = ncOf(build(RUN, e));
    // never paired with the instrument: so v1 rebuilds it, and the copy carries it by its identifier at the chain end
    const p2 = build(RUN, e);
    const tail = (trackInsert(p2, 'Bass').track as { chain: Array<{ $external?: { legacy: { juceIdentifier?: string } } }> }).chain.slice(-1)[0];
    expect(tail?.$external?.legacy.juceIdentifier).toBe('VST3-Clean EQ-1a2b3c4d-5e6f7a8b');
    expect(nc['track effects v1 rebuilds from its FX blob with no identifier (not carried)']?.detail).toContain('Kick: Kick Clip');
  });
});

describe('S-559: sampler zones and plugin-identifier slots', () => {
  const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => (trackInsert(p, name).track as { chain: Array<Record<string, unknown>> }).chain;
  const ncOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));

  itConverts('the Drums sampler carries its SOUNDs as zones: $file ids, keys clamped 0-127, sorted by minKey, non-overlapping', () => {
    const p = build(RUN, editWithDrums());
    const zones = (chainOf(p, 'Drums')[0] as { zones: Array<{ sample: { $file: string }; rootKey: number; minKey: number; maxKey: number; openEnded: boolean }> }).zones;
    expect(zones.map((z) => [z.minKey, z.maxKey, z.rootKey, z.openEnded])).toEqual([
      [35, 35, 35, false], // Kick Low
      [36, 36, 36, false], // Kick (gainDb/pan given as 0: carried)
      [38, 38, 38, true], // Snare, openEnded "1"
      [127, 127, 127, false], // Huge: 200-400 / key 300 clamped to 127 as v1 does
    ]);
    // the same source under two sounds is one file id; the file table names only <tmp>/files copies
    expect(zones[0]?.sample.$file).toBe(zones[1]?.sample.$file);
    for (const z of zones) expect(p.files[z.sample.$file]).toMatch(/^files\/z\d+\.wav$/);
  });

  itConverts('every sound left out is reported by track name with why (overlap, gain/pan/start/length, minNote > maxNote, missing, not a path)', () => {
    const d = ncOf(build(RUN, editWithDrums()))['sampler sounds not carried']?.detail ?? '';
    expect(d).toContain('Drums: Kick Overlap: keys 36-37 overlap an earlier sound');
    expect(d).toContain("Drums: Loud Hat: gainDb not 0 (the new engine's zone has no such setting yet)");
    expect(d).toContain('Drums: Backwards: minNote 60 is above maxNote 50 (silent in v1; never swapped)');
    expect(d).toContain('Drums: Gone: missing');
    expect(d).toContain('Drums: Relative: its source is not a file path');
  });

  itConverts('D-452: no sound path in the plan (only file ids), the sound folder is protected; the v1 files are untouched', () => {
    const before = fs.readFileSync(path.join(SOUNDS_DIR, 'kick.wav'));
    const p = build(RUN, editWithDrums());
    const text = planFiles(p).map((f) => f.bytes.toString('utf8')).join('\n');
    expect(text).not.toContain(SOUNDS_DIR);
    expect(fs.readFileSync(path.join(SOUNDS_DIR, 'kick.wav')).equals(before)).toBe(true);
    // collectZoneRequests names each distinct absolute source once (the relative one is never a request)
    expect(collectZoneRequests(editWithDrums()).map((r) => path.basename(r.source)).sort()).toEqual(['hat.wav', 'kick.wav', 'missing.wav', 'snare.wav']);
  });

  it('a blob entry the Edit lacks goes in at the chain end by its plugin identifier: enabled from the blob, rawState as raw', () => {
    const p = build();
    const tail = chainOf(p, 'Bass').slice(-1)[0] as { $external: { id: string; enabled: boolean; legacy: Record<string, string>; state: { blob: string; encoding: string } } };
    expect(tail.$external.legacy).toEqual({ juceIdentifier: 'VST3-Clean EQ-1a2b3c4d-5e6f7a8b' });
    expect(tail.$external.enabled).toBe(false);
    expect(tail.$external.state.encoding).toBe('raw');
    expect((p.blobs.get(tail.$external.state.blob) as Buffer).toString()).toBe('QUFBQQ==');
  });

  itConverts('the plan validates against the S-559 schema (legacy oneOf, $file zones)', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(build(RUN, editWithDrums()).plan)))).toBe(true);
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(build().plan)))).toBe(true);
  });
});

describe('E1 follow-up (mgmt 11-12): pool tracks, and drops split by what v1 plays', () => {
  const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => (trackInsert(p, name).track as { chain: Array<Record<string, unknown>> }).chain;
  const ncOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));
  const diffOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.different.map((n) => [n.what, n]));
  const plug = (position: number, attrs: Record<string, string>): unknown => ({ position, attrs, state: null, curves: [] });
  const vitalOn = (position: number, enabled: string): unknown => plug(position, { type: 'vst', name: 'Vital', filename: '/Library/Audio/Plug-Ins/VST3/Vital.vst3', uniqueId: '6e1cebf4', uid: '1', manufacturer: 'Vital Audio', enabled });

  it("v1's pool prefix is the one stage A skips", () => {
    expect(POOL_TRACK_PREFIX).toBe(POOL_PREFIX);
  });

  it('__pool_* Edit tracks (transient, v1 deletes them on open) are never bound, carried or reported; a real orphan still is', () => {
    const e = edit();
    (e.tracks as unknown[]).push(
      { index: 1, parent: null, element: 'TRACK', attrs: { name: '__pool_0', mute: '1' }, plugins: [vitalOn(0, '1')] },
      { index: 2, parent: null, element: 'TRACK', attrs: { name: '__pool_1', mute: '1' }, plugins: [vitalOn(0, '1')] },
      { index: 3, parent: null, element: 'TRACK', attrs: { name: 'Ghost Lead' }, plugins: [vitalOn(0, '1')] }
    );
    const p = build(RUN, e);
    expect(ncOf(p)['Edit tracks no row claims (their plugins are not carried)']).toMatchObject({ count: 1, detail: 'Ghost Lead (1 plugins)' });
    expect(JSON.stringify(p.report)).not.toContain('__pool_');
  });

  const extName = (c: Record<string, unknown> | undefined): string | undefined => (c?.$external as { legacy?: { name?: string } } | undefined)?.legacy?.name;
  const UNHEARD = 'instruments and samplers v1 does not hear: a later one replaces their sound (dropped)';
  const OFF = 'instruments and samplers switched off beside the one v1 hears (v1 does not play them either; dropped)';
  // an UNFROZEN sampler-marker track (Drums is frozen: its flags come from the freeze), on its own snapshot copy
  const PERC = '0aaaaaaa-0000-4000-8000-0000000000f9';
  let percStore: ReadonlyLegacyStore;
  beforeAll(() => {
    const copy = path.join(scratch, 'snapshot-perc.sqlite');
    fs.copyFileSync(path.join(scratch, 'snapshot.sqlite'), copy);
    const w = new Database(copy);
    w.prepare(`INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, instrument_plugin_id) VALUES (?, ?, ?, 7, 'Perc', 'drums', '[]', 0.7, 'bound', 'sas.drum-sampler')`).run(PERC, fx.projectId, fx.ids.sceneA);
    w.close();
    percStore = new ReadonlyLegacyStore(copy);
  });
  afterAll(() => percStore.close());
  const drumsWith = (plugins: unknown[]): BuiltPlan => {
    const e = edit();
    (e.tracks as unknown[]).push({ index: 9, parent: null, element: 'TRACK', attrs: { name: 'Perc', sasTrackId: PERC }, plugins });
    return buildConvertPlan({ store: percStore, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)] });
  };
  const sampler = (position: number, enabled: string, sound: string): unknown => ({
    position,
    attrs: { type: 'sampler', name: 'Sampler', enabled },
    state: null,
    curves: [],
    other: [{ name: 'SOUND', attrs: { name: sound, source: `${SOUNDS_DIR}/kick.wav`, keyNote: '36', minNote: '36', maxNote: '36' } }],
  });

  it('a later enabled instrument replaces the first in v1: it is carried as chain[0]; the first is a difference v1 does not hear; a switched-off one too', () => {
    const e = edit();
    const bass = (e.tracks as Array<{ plugins: unknown[] }>)[0] as { plugins: unknown[] };
    bass.plugins.push(vitalOn(6, '1'), vitalOn(7, '0'));
    const p = build(RUN, e);
    const chain = chainOf(p, 'Bass');
    expect((chain[0]?.$external as { id?: string } | undefined)?.id).toBe(freshId(RUN, 'slot', `slot:${fx.ids.midiTrack}:6`));
    expect(chain.filter((c) => extName(c) === 'Vital')).toHaveLength(1);
    expect(diffOf(p)[UNHEARD]).toMatchObject({ count: 1, detail: 'Bass: Vital (v1 hears Vital)' });
    expect(diffOf(p)[OFF]).toMatchObject({ count: 1, detail: 'Bass: Vital' });
    expect(p.report.notCarried.map((n) => n.what).filter((w) => /zombie|still plays|v1 does not hear/.test(w))).toEqual([]);
  });

  it('a sampler-marker track takes the marker path before the reuse check (v1): sampler then an enabled Surge, v1 hears Surge, so Surge is carried', () => {
    const surge = plug(1, { type: 'vst', name: 'Vital', filename: '/Library/Audio/Plug-Ins/VST3/Vital.vst3', uniqueId: '6e1cebf4', uid: '1', manufacturer: 'Vital Audio', enabled: '1' });
    const p = drumsWith([sampler(0, '1', 'Kick'), surge, plug(2, { type: 'volume' })]);
    const chain = chainOf(p, 'Perc');
    expect(extName(chain[0])).toBe('Vital');
    expect(chain.some((c) => c.type === 'sampler')).toBe(false);
    expect(diffOf(p)[UNHEARD]?.detail).toContain('Perc: Sampler (v1 hears Vital)');
    expect(diffOf(p)["instruments that differ from the DB record: the Edit copy's instrument is used"]?.detail ?? '').not.toContain('Perc');
  });

  it('stacked enabled samplers: v1 hears the last (each clears the buffer); it is carried with ITS sounds, the others are differences', () => {
    const p = drumsWith([sampler(0, '1', 'First'), sampler(1, '1', 'Second'), sampler(2, '0', 'Off'), plug(3, { type: 'volume' })]);
    const chain = chainOf(p, 'Perc');
    expect(chain[0]).toMatchObject({ type: 'sampler', id: freshId(RUN, 'slot', `slot:${PERC}:1`), enabled: true });
    expect(chain.filter((c) => c.type === 'sampler')).toHaveLength(1);
    expect(diffOf(p)[UNHEARD]).toMatchObject({ count: 1, detail: 'Perc: Sampler (v1 hears Sampler)' });
    expect(diffOf(p)[OFF]).toMatchObject({ count: 1 });
  });

  it('a frozen or switched-off track (no source enabled) carries its first source with its own flag', () => {
    const p = drumsWith([sampler(0, '0', 'A'), sampler(1, '0', 'B')]);
    expect(chainOf(p, 'Perc')[0]).toMatchObject({ type: 'sampler', id: freshId(RUN, 'slot', `slot:${PERC}:0`) });
  });

  it('a reused instrument of a format stage B cannot resolve (an AU bundle path) is a D-454 drop only: no sampler message, no sampler slot', () => {
    const e = edit();
    const bass = (e.tracks as Array<{ plugins: unknown[] }>)[0] as { plugins: unknown[] };
    bass.plugins = [plug(0, { type: 'vst', name: 'Vital', filename: '/Library/Audio/Plug-Ins/Components/Vital.component', uniqueId: '1', uid: '1', manufacturer: 'Vital Audio', enabled: '0' }), plug(1, { type: 'volume' })];
    const p = build(RUN, e);
    expect(ncOf(p)[NOT_CARRIED_FORMAT]?.detail).toContain('Bass: Vital');
    expect(ncOf(p)['sampler tracks with no sampler in the Edit copy (no sounds to carry)']?.detail ?? '').not.toContain('Bass'); // (the fixture's Drums row has no Edit track here)
    expect(chainOf(p, 'Bass').some((c) => c.type === 'sampler')).toBe(false);
    expect(chainOf(p, 'Bass').some((c) => (c.$external as { legacy: { name?: string } } | undefined)?.legacy.name === 'Vital')).toBe(false);
  });

  it('S-569 AU9: a reused AU instrument (by identifier) is the source v1 hears: chain[0], its six attributes, its flag', () => {
    const e = edit();
    const bass = (e.tracks as Array<{ plugins: unknown[] }>)[0] as { plugins: unknown[] };
    bass.plugins = [plug(0, { type: 'vst', name: 'Vital', filename: 'AudioUnit:Synths/aumu,Vitl,Vita', uniqueId: '1', uid: '1', manufacturer: 'Vital Audio', enabled: '0' }), plug(1, { type: 'volume' })];
    const p = build(RUN, e);
    expect(ncOf(p)[NOT_CARRIED_FORMAT]).toBeUndefined();
    const chain = chainOf(p, 'Bass');
    expect(chain[0]?.$external).toMatchObject({ enabled: false, legacy: { type: 'vst', filename: 'AudioUnit:Synths/aumu,Vitl,Vita', uniqueId: '1', uid: '1', name: 'Vital', manufacturer: 'Vital Audio' } });
    expect(chain.some((c) => c.type === 'sampler')).toBe(false);
  });

  it('D-403: effects ahead of the source v1 hears were silent in v1: carried after it switched OFF with their state; with no source on they stay as they were', () => {
    const fxAhead = (position: number): unknown => ({ position, attrs: { type: 'vst', name: 'Rift', filename: '/Library/Audio/Plug-Ins/VST3/Rift.vst3', uniqueId: '3333cccc', uid: '', manufacturer: 'Minimal Audio', enabled: '1' }, state: { text: '4.RIFTSTATE' }, curves: [] });
    const p = drumsWith([fxAhead(0), plug(1, { type: 'reverb', name: 'Reverb', enabled: '1' }), sampler(2, '1', 'Kick'), plug(3, { type: 'delay', name: 'Delay', enabled: '1' })]);
    const chain = chainOf(p, 'Perc');
    expect(chain.map((c) => [c.type ?? extName(c), c.type === undefined ? (c.$external as { enabled: boolean }).enabled : c.enabled])).toEqual([
      ['sampler', true],
      ['Rift', false],
      ['tracktion', false],
      ['tracktion', true], // the delay after the sampler plays, as in v1
    ]);
    expect((chain[1]?.$external as { state: unknown }).state).not.toBeNull(); // its state is kept
    expect(diffOf(p)['effects ahead of the instrument were silent in v1; carried switched off']).toMatchObject({ count: 2, detail: 'Perc: Rift; Perc: Reverb' });
    expect(diffOf(p)['effects ahead of the instrument now play after it']).toBeUndefined();
    const off = drumsWith([plug(0, { type: 'reverb', name: 'Reverb', enabled: '1' }), sampler(1, '0', 'Kick')]);
    expect(chainOf(off, 'Perc')[1]).toMatchObject({ builtin: 'reverb', enabled: true });
    expect(diffOf(off)['effects ahead of the instrument now play after it']?.detail).toBe('Perc: Reverb');
  });
});

describe('S-569 AU9 (ADR 0012 C9, core a468c3d): AudioUnit slots ride the plan as the Edit names them', () => {
  const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => (trackInsert(p, name).track as { chain: Array<Record<string, unknown>> }).chain;
  type Ext = { id: string; enabled: boolean; legacy: Record<string, string>; state: { blob: string; encoding: string } | null };
  const extOf = (c: Record<string, unknown> | undefined): Ext | undefined => c?.$external as Ext | undefined;
  const AU_DELAY = { type: 'vst', filename: 'AudioUnit:Effects/aufx,dely,appl', uniqueId: '', uid: '', name: 'AUDelay', manufacturer: 'Apple' };

  it("a track's AU effect is an $external with the Edit's six attributes (zero ids absent), in the Edit's order, its own flag and fresh slot id", () => {
    const p = build();
    const chain = chainOf(p, 'Bass');
    const au = chain.map(extOf).find((x) => x?.legacy.filename?.startsWith('AudioUnit:'));
    expect(au).toBeDefined();
    expect(au?.legacy).toEqual(AU_DELAY); // exactly the core's LegacyPlugin: type, filename, uniqueId, uid, name, manufacturer
    expect(au?.enabled).toBe(true);
    expect(au?.state).toBeNull(); // the Edit holds none
    expect(au?.id).toBe(freshId(RUN, 'slot', `slot:${fx.ids.midiTrack}:5`));
    expect(chain[3]?.$external).toBe(au); // position 5, after Vital, CHOWTapeModel and the reverb (the FX blob's rebuild follows)
  });

  it("carries an AU's Edit state in the legacy memory-block encoding used by the Core SASP converter", () => {
    const e = edit();
    const bass = (e.tracks as unknown as Array<{ plugins: Array<Record<string, unknown>> }>)[0] as { plugins: Array<Record<string, unknown>> };
    const au = bass.plugins.find((pl) => (pl.attrs as Record<string, string>).name === 'AUDelay') as Record<string, unknown>;
    au.state = { text: '5.AUPLISTSTATE' };
    const p = build(RUN, e);
    const ext = chainOf(p, 'Bass').map(extOf).find((x) => x?.legacy.name === 'AUDelay');
    expect(ext?.state?.encoding).toBe('juce-memoryblock');
    expect((p.blobs.get(ext?.state?.blob as string) as Buffer).toString()).toBe('5.AUPLISTSTATE');
  });

  it("a panel bus's AU is carried in the folder's order (S-557 rules), not reported", () => {
    const p = build(RUN, editWithBus());
    const chain = (byCommand(p, 'bus.insert')[0]?.params.bus as { chain: Array<Record<string, unknown>> }).chain;
    const names = chain.map((c) => extOf(c)?.legacy.name ?? (c as { builtin?: string }).builtin);
    expect(names).toEqual(['Bus Verb', 'compressor', 'Bus Comp', 'AU Echo', 'Edit Only Rift']);
    expect(extOf(chain[3])?.legacy).toEqual({ type: 'vst', filename: 'AudioUnit:Effects/aufx,echo,appl', uniqueId: '', uid: '', name: 'AU Echo', manufacturer: 'Apple' });
    expect(p.report.notCarried.find((n) => n.what === NOT_CARRIED_FORMAT)).toBeUndefined();
  });

  it('the AU test is the core\'s: the AudioUnit: prefix, case kept (a lower-case prefix is not an AU to the core)', () => {
    expect(isAuIdentifierFilename('AudioUnit:Effects/aufx,xaRC,xlnA')).toBe(true);
    expect(isAuIdentifierFilename('audiounit:Effects/aufx,xaRC,xlnA')).toBe(false);
    expect(isAuIdentifierFilename('/Library/Audio/Plug-Ins/Components/RC-20 Retro Color.component')).toBe(false);
  });

  itConverts('a plan carrying AU slots still validates against convert-plan/1 (core a468c3d 21ee8052; S-627/S-628: + $derivedFaderCurve, core de0992f b97d7d9c)', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    expect(ajv.validate(planSchema, JSON.parse(canonicalJson(build(RUN, editWithBus()).plan)))).toBe(true);
    const sha = createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../../../../shared/convert/convert-plan-1.schema.json'))).digest('hex');
    expect(sha).toBe('469599476ab050b340c1678f0083705bd9e8b344d0b9caa573b4bd1c54ef79c5');
  });
});

// ---- S-627: the v1 volume lane; an Animate fade v1 pushed and nobody redrew goes as $derivedFaderCurve (#29 A2, Q4) ----

describe('S-627: v1 volume lanes, derived (Animate fades) or the user\'s', () => {
  const ANIM = '@signalsandsorcery/animate';
  const FADE = { id: 'anim-fade', type: 'fade-in', enabled: true, targets: [] as string[], params: { amount: 1, lengthBars: 4 } };
  // v1's push: compileAnimation's dB points, through setTrackVolumeAutomation (clamp, the legacy engine's float
  // decibelsToVolumeFaderPosition), stored in the Edit as POINT t/v/c strings
  const v1Points = (trackDbId: string, bars: number, bpm: number, spec = FADE): Array<{ attrs: Record<string, string> }> =>
    (compileAnimation({ ...spec, targets: [trackDbId] } as never, { barQn: 4, loopLengthQn: bars * 4, bpm }).pushes[0] as { points: Array<{ time: number; db: number }> }).points.map((p) => ({
      attrs: { t: String(p.time), v: String(dbToFaderPositionF32(p.db)), c: '0.0' },
    }));
  const withLanes = (lanes: Record<string, Array<{ attrs: Record<string, string> }>>, extra: Record<string, unknown[]> = {}): EditJson => {
    const e = editWithDrums();
    for (const t of e.tracks as EditJsonTrack[]) {
      const id = String(t.attrs.sasTrackId ?? '');
      const pts = lanes[id];
      if (pts) {
        t.plugins = t.plugins.filter((p) => p.attrs.type !== 'volume');
        t.plugins.push({ position: 9, attrs: { type: 'volume', enabled: '1' }, state: null, curves: [{ attrs: { paramID: 'volume' }, points: pts }, ...((extra[id] ?? []) as never[])] });
      }
    }
    return e;
  };
  const snapWith = (rows: Array<[scene: string, key: string, value: unknown]>, tempo?: number): ReadonlyLegacyStore => {
    const snap = path.join(scratch, `snap-s627-${Math.random().toString(16).slice(2)}.sqlite`);
    fs.copyFileSync(path.join(scratch, 'snapshot.sqlite'), snap);
    const w = new Database(snap);
    const ins = w.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, ?, ?)`);
    rows.forEach(([scene, key, value], i) => ins.run(`pd-s627-${i}`, ANIM, fx.projectId, scene, key, JSON.stringify(value)));
    if (tempo !== undefined) w.prepare(`UPDATE projects SET tempo = ? WHERE id = ?`).run(tempo, fx.projectId);
    w.close();
    return new ReadonlyLegacyStore(snap);
  };
  const plan = (s: ReadonlyLegacyStore, e: EditJson): BuiltPlan =>
    buildConvertPlan({ store: s, projectId: fx.projectId, runId: RUN, snapshotSha: SHA, takenAt: '2026-11-11T00:00:00.000Z', edit: e, clones: new Map(clones.map((c) => [c.key, c])), instrumentView: view, protectedRoots: [fx.userData, path.dirname(fx.media.kick)], fileHeader: (rel: string) => audioFileHeader(path.join(scratch, 'run', rel)) });
  const laneOf = (p: BuiltPlan, name: string): Record<string, unknown> | undefined => (trackInsert(p, name).track as { volumeAutomation?: Record<string, unknown> }).volumeAutomation;
  const pushed = (trackDbId: string, slot = 'volume-curve'): unknown => ({ version: 1, pushed: { 'anim-fade': { slots: [{ trackDbId, slot }] } } });
  const blobFor = (trackDbId: string, spec = FADE): unknown => ({ version: 1, animations: [{ ...spec, targets: [trackDbId] }] });
  const diffs = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.different.map((d) => [d.what, d]));
  const diffOf = diffs;
  const ncOf = (p: BuiltPlan): Record<string, { count: number; detail?: string }> => Object.fromEntries(p.report.notCarried.map((n) => [n.what, n]));

  it('the fade the compiler makes is the Edit\'s positions (golden, computed independently: exp((dB - 6) / 20))', () => {
    const want = compiledFade({ ...FADE, targets: ['t'] } as never, 't', sceneShape(8, null, 112)) as Array<[number, number]>;
    expect(want).toHaveLength(17);
    const lengthSec = 4 * 4 * (60 / 112);
    expect(want[0]?.[0]).toBe(0);
    expect(want[16]?.[0]).toBeCloseTo(lengthSec, 12);
    expect(Math.abs((want[0] as [number, number])[1] - Math.exp(-66 / 20)) / Math.exp(-66 / 20)).toBeLessThan(1e-6); // -60 dB floor
    expect(Math.abs((want[16] as [number, number])[1] - Math.exp(-6 / 20)) / Math.exp(-6 / 20)).toBeLessThan(1e-6); // 0 dB
    expect(Math.abs(dbToFaderPositionF32(-200) - Math.exp(-86 / 20)) / Math.exp(-86 / 20)).toBeLessThan(1e-6); // clamped to -80 first, as v1's engine
    expect(Math.fround(dbToFaderPositionF32(-3))).toBe(dbToFaderPositionF32(-3)); // a float, as the legacy engine stores it
    expect(faderPositionToDb(dbToFaderPositionF32(-12))).toBeCloseTo(-12, 4);
    // a fade-out ends the loop; a 3/4 scene's bar is 3 quarters
    const out = compiledFade({ ...FADE, type: 'fade-out', targets: ['t'] } as never, 't', sceneShape(4, '3/4', 120)) as Array<[number, number]>;
    expect(out[16]?.[0]).toBeCloseTo(4 * 3 * 0.5, 12);
    expect(out[0]?.[0]).toBeCloseTo(0, 12); // lengthBars 4 = the whole 4-bar loop
  });

  itConverts('(i) the push record names the slot AND (ii) the curve is the fade now: $derivedFaderCurve on the plan\'s fresh track; no reserved key anywhere', () => {
    const s = snapWith([[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]]);
    try {
      const p = plan(s, withLanes({ [fx.ids.midiTrack]: v1Points(fx.ids.midiTrack, 8, 112) }));
      const lane = laneOf(p, 'Bass') as { $derivedFaderCurve: Array<[number, number]> };
      expect(Object.keys(lane)).toEqual(['$derivedFaderCurve']);
      expect(lane.$derivedFaderCurve).toHaveLength(17);
      expect(lane.$derivedFaderCurve[16]).toEqual([4 * 4 * (60 / 112), dbToFaderPositionF32(0)]);
      // the placeholder sits on the track value whose id is the plan's fresh id for the v1 track (never the DB id)
      const t = trackInsert(p, 'Bass').track as { id: string };
      expect(t.id).not.toBe(fx.ids.midiTrack);
      expect(t.id).toBe(freshId(RUN, 'track', fx.ids.midiTrack));
      expect(p.report.lanes).toEqual({ derived: 1, user: 0, editedAfterPush: 0, fadeWithoutPushState: 0 });
      expect(diffs(p)[LANE_EDITED_AFTER_PUSH]).toBeUndefined();
      // C10(c): stage A never writes the key; stage B sets it from the placeholder
      const bytes = canonicalJson(p.plan);
      expect(bytes).not.toContain('sasLaneDerived');
      expect(bytes).not.toContain('sasDeckClone');
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      expect(ajv.validate(planSchema, JSON.parse(bytes))).toBe(true);
      expect(ajv.validate((planSchema as { $defs: Record<string, object> }).$defs.$derivedFaderCurve as object, lane)).toBe(true);
    } finally {
      s.close();
    }
  });

  it('within the curve\'s resolution: a float step off is still the fade; 1e-4 off is not', () => {
    const s = snapWith([[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]]);
    try {
      const nudge = (by: (v: number) => number): Array<{ attrs: Record<string, string> }> => v1Points(fx.ids.midiTrack, 8, 112).map((p, i) => (i === 5 ? { attrs: { ...p.attrs, v: String(by(Number(p.attrs.v))) } } : p));
      const ulp = (v: number): number => { const b = new Float32Array([v]); new Int32Array(b.buffer)[0] += 1; return b[0] as number; };
      expect(Object.keys(laneOf(plan(s, withLanes({ [fx.ids.midiTrack]: nudge(ulp) })), 'Bass') as object)).toEqual(['$derivedFaderCurve']);
      expect(Object.keys(laneOf(plan(s, withLanes({ [fx.ids.midiTrack]: nudge((v) => v + 1e-4) })), 'Bass') as object)).toEqual(['$faderCurve']);
    } finally {
      s.close();
    }
  });

  it('s628_stageA_marks_redrawn: a redrawn lane under a push record is NOT marked: $faderCurve + "fade no longer matches Animate\'s"', () => {
    const s = snapWith([[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]]);
    try {
      const fade = v1Points(fx.ids.midiTrack, 8, 112);
      const redraws: Array<Array<{ attrs: Record<string, string> }>> = [
        fade.map((p, i) => (i === 8 ? { attrs: { ...p.attrs, v: '0.5' } } : p)), // a point dragged
        [...fade, { attrs: { t: '9.5', v: '0.2', c: '0.0' } }], // a point added
        fade.slice(0, 16), // a point removed
        fade.map((p, i) => (i === 3 ? { attrs: { ...p.attrs, c: '0.4' } } : p)), // a segment curved
        fade.map((p, i) => (i === 2 ? { attrs: { ...p.attrs, t: String(Number(p.attrs.t) + 0.01) } } : p)), // a point moved in time
      ];
      expect(LANE_EDITED_AFTER_PUSH).toBe("fade no longer matches Animate's (edited, or the scene's tempo, bars or meter changed since it was pushed): carried as the user's");
      for (const pts of redraws) {
        const p = plan(s, withLanes({ [fx.ids.midiTrack]: pts }));
        const lane = laneOf(p, 'Bass') as Record<string, unknown>;
        expect(Object.keys(lane)).toEqual(['$faderCurve']);
        expect(lane.$derivedFaderCurve).toBeUndefined();
        expect(diffs(p)[LANE_EDITED_AFTER_PUSH]).toMatchObject({ count: 1, detail: 'Bass' });
        expect(p.report.lanes).toMatchObject({ derived: 0, user: 1, editedAfterPush: 1 });
      }
    } finally {
      s.close();
    }
  });

  it('(ii) is "now": a tempo, bar or fade length changed since the push makes the old curve the user\'s', () => {
    const fadeAt112 = v1Points(fx.ids.midiTrack, 8, 112);
    for (const [rows, tempo] of [
      [[[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]], 120], // tempo moved
      [[[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack, { ...FADE, params: { amount: 1, lengthBars: 2 } })], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]], undefined], // knob moved
      [[[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack, { ...FADE, enabled: false })], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]], undefined], // switched off
      [[[fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack)]], undefined], // the blob is gone
    ] as Array<[Array<[string, string, unknown]>, number | undefined]>) {
      const s = snapWith(rows, tempo);
      try {
        const p = plan(s, withLanes({ [fx.ids.midiTrack]: fadeAt112 }));
        expect(Object.keys(laneOf(p, 'Bass') as object)).toEqual(['$faderCurve']);
        expect(diffs(p)[LANE_EDITED_AFTER_PUSH]?.count).toBe(1);
      } finally {
        s.close();
      }
    }
  });

  it('Q4: an enabled fade in the blob with no push record is reported, not marked; no Animate data = the user\'s, silently', () => {
    const fade = v1Points(fx.ids.midiTrack, 8, 112);
    let s = snapWith([[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)]]);
    try {
      const p = plan(s, withLanes({ [fx.ids.midiTrack]: fade }));
      expect(Object.keys(laneOf(p, 'Bass') as object)).toEqual(['$faderCurve']);
      expect(diffs(p)[LANE_FADE_WITHOUT_PUSH_STATE]).toMatchObject({ count: 1, detail: 'Bass' });
      expect(p.report.lanes).toEqual({ derived: 0, user: 1, editedAfterPush: 0, fadeWithoutPushState: 1 });
    } finally {
      s.close();
    }
    // a push record for another slot, or another track, is no push record for this lane
    s = snapWith([[fx.ids.sceneA, 'animate', blobFor(fx.ids.midiTrack)], [fx.ids.sceneA, 'animatePushState', pushed(fx.ids.midiTrack, 'ducker')]]);
    try {
      expect(Object.keys(laneOf(plan(s, withLanes({ [fx.ids.midiTrack]: fade })), 'Bass') as object)).toEqual(['$faderCurve']);
    } finally {
      s.close();
    }
    s = snapWith([[fx.ids.sceneB, 'animatePushState', pushed(fx.ids.midiTrack)]]); // the record of ANOTHER scene
    try {
      const p = plan(s, withLanes({ [fx.ids.midiTrack]: fade }));
      expect(Object.keys(laneOf(p, 'Bass') as object)).toEqual(['$faderCurve']);
      expect(p.report.different.some((d) => d.what === LANE_FADE_WITHOUT_PUSH_STATE || d.what === LANE_EDITED_AFTER_PUSH)).toBe(false);
    } finally {
      s.close();
    }
  });

  it('per track and per scene: the Pad (Chorus, 4 bars) derived, the Bass the user\'s; audio tracks too', () => {
    const s = snapWith([
      [fx.ids.sceneB, 'animate', blobFor(fx.ids.padTrack)],
      [fx.ids.sceneB, 'animatePushState', pushed(fx.ids.padTrack)],
      [fx.ids.sceneA, 'animate', { version: 1, animations: [{ ...FADE, id: 'a2', targets: [fx.ids.audioTrack] }] }],
      [fx.ids.sceneA, 'animatePushState', { version: 1, pushed: { a2: { slots: [{ trackDbId: fx.ids.audioTrack.toUpperCase(), slot: 'volume-curve' }] } } }],
    ]);
    try {
      const p = plan(s, withLanes({ [fx.ids.padTrack]: v1Points(fx.ids.padTrack, 4, 112), [fx.ids.midiTrack]: [{ attrs: { t: '0', v: '0.3' } }, { attrs: { t: '2', v: '0.7' } }], [fx.ids.audioTrack]: v1Points(fx.ids.audioTrack, 8, 112) }));
      expect(Object.keys(laneOf(p, 'Pad') as object)).toEqual(['$derivedFaderCurve']);
      expect(laneOf(p, 'Bass')).toEqual({ $faderCurve: [[0, 0.3], [2, 0.7]] });
      expect(Object.keys(laneOf(p, 'Loop') as object)).toEqual(['$derivedFaderCurve']); // trackDbId matched in any case
      expect(p.report.lanes).toEqual({ derived: 2, user: 1, editedAfterPush: 0, fadeWithoutPushState: 0 });
    } finally {
      s.close();
    }
  });

  it('what the fader holds besides its volume lane: pan reported; an earlier Volume & Pan\'s lane not carried; a switched-off one left out; unreadable refused', () => {
    const e = withLanes({ [fx.ids.midiTrack]: [{ attrs: { t: '0', v: '0.5' } }] }, { [fx.ids.midiTrack]: [{ attrs: { paramID: 'pan' }, points: [{ attrs: { t: '0', v: '0' } }] }] });
    let p = build(RUN, e);
    expect(ncOf(p)[PAN_AUTOMATION_NOT_CARRIED]).toMatchObject({ count: 1, detail: 'Bass' });
    expect(laneOf(p, 'Bass')).toEqual({ $faderCurve: [[0, 0.5]] });
    const bass = (e.tracks as EditJsonTrack[]).find((t) => t.attrs.sasTrackId === fx.ids.midiTrack) as EditJsonTrack;
    bass.plugins.push({ position: 10, attrs: { type: 'volume', enabled: '1' }, state: null, curves: [] });
    p = build(RUN, e);
    expect(laneOf(p, 'Bass')).toBeUndefined(); // v1 plays the LAST one (no curve)
    expect(ncOf(p)[LANE_NOT_LAST]).toMatchObject({ count: 1, detail: 'Bass' });
    bass.plugins.pop();
    (bass.plugins[bass.plugins.length - 1] as { attrs: Record<string, string> }).attrs.enabled = '0';
    p = build(RUN, e);
    expect(laneOf(p, 'Bass')).toBeUndefined();
    expect(diffOf(p)[LANE_DISABLED]).toMatchObject({ count: 1, detail: 'Bass' });
    const bad = withLanes({ [fx.ids.midiTrack]: [{ attrs: { t: '1', v: '0.5' } }, { attrs: { t: '0.5', v: '0.5' } }] });
    p = build(RUN, bad);
    expect(laneOf(p, 'Bass')).toBeUndefined();
    expect(ncOf(p)[LANE_UNREADABLE]?.detail).toContain('Bass: point 1 goes back in time');
    p = build(RUN, withLanes({ [fx.ids.midiTrack]: [{ attrs: { t: '0', v: '-1' } }] }));
    expect(ncOf(p)[LANE_UNREADABLE]?.detail).toContain('Bass: point 0');
  });

  it('red team: a curved segment is carried as straight lines and counted as its own "different" line', () => {
    const p = build(RUN, withLanes({ [fx.ids.midiTrack]: [{ attrs: { t: '0', v: '0.7', c: '0.0' } }, { attrs: { t: '2', v: '0.3', c: '0.5' } }, { attrs: { t: '4', v: '0.6', c: '0.0' } }] }));
    expect(laneOf(p, 'Bass')).toEqual({ $faderCurve: [[0, 0.7], [2, 0.3], [4, 0.6]] });
    expect(diffOf(p)[LANE_CURVED]).toMatchObject({ count: 1, detail: 'Bass' });
    expect(LANE_CURVED).toBe('volume automation with curved segments: carried as straight lines');
    expect(diffOf(build(RUN, withLanes({ [fx.ids.midiTrack]: [{ attrs: { t: '0', v: '0.7', c: '0.0' } }] })))[LANE_CURVED]).toBeUndefined();
  });

  it('readVolumeLane alone: an empty curve is no lane; other fader parameters are plugin parameter automation', () => {
    const rep = new Report();
    expect(readVolumeLane([{ attrs: { type: 'volume' }, curves: [{ attrs: { paramID: 'volume' }, points: [] }] }], 'T', rep)).toBeNull();
    expect(readVolumeLane([{ attrs: { type: 'volume' }, curves: [{ attrs: { paramID: 'p0' }, points: [{ attrs: { t: '0', v: '1' } }] }] }], 'T', rep)).toBeNull();
    expect(rep.items('not').map((i) => i.what)).toEqual(['plugin parameter automation (deferred)']);
    expect(readVolumeLane([{ attrs: { type: 'volume' }, curves: [{ attrs: { paramID: 'volume' }, points: [{ attrs: { t: '0', v: '1', c: '0.0' } }] }] }], 'T', rep)).toEqual({ points: [[0, 1]], curved: false });
  });
});
